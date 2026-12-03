import { hash } from 'bcryptjs';
import { neonTrialSql } from '@/lib/db/neon-trial';

function tokenValue(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function tokenDigest(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function registerNeonAccount(input: { email: string; password: string; fullName: string; whatsapp: string; referralCode: string }) {
  const id = crypto.randomUUID();
  const passwordHash = await hash(input.password, 10);
  const result = await neonTrialSql()`SELECT affimatik_auth.register_pending_user(
    ${id}::uuid, ${input.email}, ${passwordHash}, ${input.fullName}, ${input.whatsapp}, ${input.referralCode}) AS account`;
  const account = result[0]?.account as { success?: boolean; workspace_id?: string } | undefined;
  if (!account?.success || !account.workspace_id) throw new Error('Neon account provisioning failed');
  return { userId: id, workspaceId: account.workspace_id };
}

export async function sendNeonAccountEmail(email: string, purpose: 'verify' | 'reset'):
  Promise<'sent' | 'not_found' | 'already_verified' | 'rate_limited'> {
  const users = await neonTrialSql()`SELECT id, email_confirmed_at FROM affimatik_auth.users
    WHERE lower(email) = ${email.trim().toLowerCase()} LIMIT 1`;
  if (!users.length) return 'not_found';
  if (purpose === 'verify' && users[0].email_confirmed_at) return 'already_verified';
  const userId = String(users[0].id);
  const recent = await neonTrialSql()`SELECT count(*)::int AS minute_count,
    count(*) FILTER (WHERE created_at > now() - interval '1 day')::int AS day_count
    FROM affimatik_auth.action_tokens WHERE user_id = ${userId}::uuid
    AND purpose = ${purpose} AND created_at > now() - interval '1 day'`;
  if (Number(recent[0]?.minute_count) >= 5) return 'rate_limited';
  const latest = await neonTrialSql()`SELECT created_at FROM affimatik_auth.action_tokens
    WHERE user_id = ${userId}::uuid AND purpose = ${purpose} ORDER BY created_at DESC LIMIT 1`;
  if (latest.length && Date.now() - new Date(String(latest[0].created_at)).getTime() < 60_000) return 'rate_limited';
  const token = tokenValue();
  const digest = await tokenDigest(token);
  const expiresAt = new Date(Date.now() + (purpose === 'verify' ? 24 : 1) * 60 * 60 * 1000).toISOString();
  await neonTrialSql()`INSERT INTO affimatik_auth.action_tokens(token_hash,user_id,purpose,expires_at)
    VALUES (${digest}, ${userId}::uuid, ${purpose}, ${expiresAt}::timestamptz)`;
  if (process.env.DEPLOYMENT_ENV === 'staging' && email.endsWith('@example.com')) {
    throw new Error('QA example.com recipient suppressed');
  }
  const key = process.env.RESEND_API_KEY;
  const base = process.env.APP_BASE_URL;
  if (!key || !base || !/^https:\/\/affimatik\.online$|^https:\/\/affimatik-neon-restore-staging\.[a-z0-9-]+\.workers\.dev$/.test(base)) {
    throw new Error('Neon account email sender unavailable');
  }
  const url = `${base}/auth/callback#neon_token=${token}&type=${purpose === 'verify' ? 'signup' : 'recovery'}`;
  const title = purpose === 'verify' ? 'Sahkan emel AffiMatik anda' : 'Tetapkan semula kata laluan AffiMatik';
  const action = purpose === 'verify' ? 'Sahkan emel' : 'Tetapkan kata laluan';
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: process.env.PAYMENT_EMAIL_FROM || 'AffiMatik <noreply@affimatik.online>',
      to: [email], subject: title,
      text: `${title}\n\n${url}\n\nPautan ini tamat tempoh dalam ${purpose === 'verify' ? '24 jam' : '1 jam'}. Jika anda tidak meminta emel ini, abaikan sahaja.`,
      html: `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#172033"><h1 style="font-size:24px">${title}</h1><p>Klik butang di bawah untuk meneruskan.</p><p><a href="${url}" style="display:inline-block;background:#5045df;color:#fff;padding:14px 22px;border-radius:10px;text-decoration:none;font-weight:700">${action}</a></p><p style="font-size:13px;color:#64748b">Pautan tamat tempoh dalam ${purpose === 'verify' ? '24 jam' : '1 jam'}. Jika anda tidak meminta emel ini, abaikan sahaja.</p></div>` }),
  });
  if (!response.ok) throw new Error(`Resend account email HTTP ${response.status}`);
  return 'sent';
}

export async function consumeNeonAccountToken(token: string, purpose: 'verify' | 'reset', password?: string): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(token)) return false;
  const digest = await tokenDigest(token);
  const passwordHash = purpose === 'reset' && password ? await hash(password, 10) : null;
  const rows = await neonTrialSql()`SELECT affimatik_auth.consume_action_token(
    ${digest}, ${purpose}, ${passwordHash}) AS used`;
  return rows[0]?.used === true;
}
