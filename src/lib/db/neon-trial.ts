import { neon } from '@neondatabase/serverless';
import { compare } from 'bcryptjs';

export function neonTrialEnabled(): boolean {
  if (process.env.DEPLOYMENT_ENV === 'production') {
    // Cutover is atomic: login must never switch before REST and asset storage.
    const api = process.env.AFFIMATIK_NEON_DATA_API_URL;
    const legacyBase = process.env.SUPABASE_URL;
    let sameDatabase = false;
    try {
      if (api && legacyBase) {
        const apiUrl = new URL(api);
        const baseUrl = new URL(legacyBase);
        sameDatabase = apiUrl.protocol === 'https:' &&
          apiUrl.hostname.endsWith('.apirest.c-5.ap-southeast-1.aws.neon.tech') &&
          apiUrl.pathname === '/neondb/rest/v1' &&
          baseUrl.origin === apiUrl.origin && baseUrl.pathname === '/neondb' &&
          !baseUrl.search && !baseUrl.hash;
      }
    } catch { /* Invalid destinations fail closed. */ }
    return process.env.AFFIMATIK_NEON_CUTOVER_ENABLED === 'true' &&
      process.env.AFFIMATIK_NEON_REST_ENABLED === 'true' &&
      process.env.AFFIMATIK_NEON_ASSETS_ENABLED === 'true' &&
      Boolean(process.env.AFFIMATIK_NEON_TRIAL_DATABASE_URL) && sameDatabase;
  }
  return process.env.AFFIMATIK_NEON_TRIAL_ENABLED === 'true';
}

export function neonTrialSql() {
  const uri = process.env.AFFIMATIK_NEON_TRIAL_DATABASE_URL;
  if (!uri) throw new Error('Neon trial connection is missing.');
  const parsed = new URL(uri);
  if (parsed.protocol !== 'postgresql:' || !parsed.hostname.endsWith('.aws.neon.tech') || parsed.pathname !== '/neondb') {
    throw new Error('Unexpected Neon trial database destination.');
  }
  return neon(uri);
}

export async function neonTrialWallet(workspaceId: string) {
  const rows = await neonTrialSql()`SELECT workspace_id, balance, reserved_balance, lifetime_granted,
    lifetime_spent, updated_at FROM public.credit_wallets WHERE workspace_id = ${workspaceId}::uuid`;
  if (rows.length !== 1) throw new Error('Existing customer wallet not found in Neon trial.');
  const row = rows[0];
  return {
    workspaceId: String(row.workspace_id), balance: Number(row.balance),
    reservedBalance: Number(row.reserved_balance), lifetimeGranted: Number(row.lifetime_granted),
    lifetimeSpent: Number(row.lifetime_spent), updatedAt: String(row.updated_at),
  };
}

export type NeonTrialIdentity = {
  userId: string;
  email: string;
  fullName: string;
  workspaceId: string;
  role: 'owner' | 'admin' | 'member';
  tier: 'free' | 'starter' | 'pro' | 'agency';
  emailVerified: boolean;
};

/** Preserves the original user and workspace IDs; never creates an empty fallback account. */
export async function authenticateNeonTrial(email: string, password: string): Promise<NeonTrialIdentity | null> {
  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail || typeof password !== 'string' || !password) return null;
  const users = await neonTrialSql()`SELECT u.id, u.email, u.email_confirmed_at, u.encrypted_password,
      p.full_name, p.tier, p.default_workspace_id
    FROM affimatik_auth.users u
    JOIN public.profiles p ON p.id = u.id
    WHERE lower(u.email) = ${normalizedEmail}
    LIMIT 1`;
  if (users.length !== 1 || typeof users[0].encrypted_password !== 'string') return null;
  const user = users[0];
  if (!await compare(password, user.encrypted_password)) return null;
  const memberships = await neonTrialSql()`SELECT m.workspace_id, m.role
    FROM public.workspace_members m
    JOIN public.workspaces w ON w.id = m.workspace_id
    WHERE m.user_id = ${user.id}::uuid AND w.status = 'active'
    ORDER BY (m.workspace_id = ${user.default_workspace_id}::uuid) DESC, m.created_at ASC
    LIMIT 1`;
  if (memberships.length !== 1) throw new Error('Neon trial account has no active workspace.');
  const membership = memberships[0];
  await neonTrialWallet(String(membership.workspace_id));
  return {
    userId: String(user.id), email: String(user.email).trim().toLowerCase(),
    fullName: String(user.full_name || String(user.email).split('@')[0]),
    workspaceId: String(membership.workspace_id),
    role: membership.role as NeonTrialIdentity['role'],
    tier: user.tier as NeonTrialIdentity['tier'],
    emailVerified: Boolean(user.email_confirmed_at),
  };
}
