import { neon } from '@neondatabase/serverless';
import { compare } from 'bcryptjs';

const uri = process.env.AFFIMATIK_NEON_TRIAL_DATABASE_URL;
const email = process.env.AFFIMATIK_QA_EMAIL?.trim().toLowerCase();
const password = process.env.AFFIMATIK_QA_PASSWORD;
if (!uri || !email || !password) throw new Error('Trial database and QA credentials required.');
const parsed = new URL(uri);
if (parsed.username !== 'neondb_owner' || !parsed.hostname.endsWith('.aws.neon.tech') || parsed.pathname !== '/neondb') {
  throw new Error('Unexpected trial destination.');
}
const sql = neon(uri);
const rows = await sql`SELECT u.id, u.encrypted_password, p.default_workspace_id,
  w.balance, w.reserved_balance
  FROM affimatik_auth.users u
  JOIN public.profiles p ON p.id = u.id
  LEFT JOIN public.credit_wallets w ON w.workspace_id = p.default_workspace_id
  WHERE lower(u.email) = ${email} LIMIT 1`;
if (!rows.length) {
  console.log(JSON.stringify({ qaAccountPresent: false, loginVerified: false }));
  process.exit(0);
}
const row = rows[0];
const passwordValid = typeof row.encrypted_password === 'string' &&
  await compare(password, row.encrypted_password);
console.log(JSON.stringify({ qaAccountPresent: true, loginVerified: Boolean(passwordValid),
  originalWorkspacePresent: Boolean(row.default_workspace_id), walletPresent: row.balance !== null,
  reservedCreditsSafe: row.balance !== null && row.reserved_balance !== null }));
if (!passwordValid || row.balance === null) process.exitCode = 1;
