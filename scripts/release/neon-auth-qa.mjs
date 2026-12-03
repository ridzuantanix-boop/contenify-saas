import pg from 'pg';
import { randomBytes, createHash } from 'node:crypto';

const base = 'https://affimatik-neon-restore-staging.nanotiva-garden.workers.dev';
const gate = process.env.AFFIMATIK_STAGING_GATE_SECRET;
const dbUrl = process.env.AFFIMATIK_NEON_QA_DATABASE_URL;
if (!gate || !dbUrl || !new URL(dbUrl).hostname.startsWith('ep-cold-bonus-biu4ucj3-')) throw new Error('QA destination missing');
const email = `codex.neon.register.${Date.now()}@example.com`;
const password = randomBytes(24).toString('hex');
const nextPassword = randomBytes(24).toString('hex');
async function call(path, body) {
  const response = await fetch(base + path, { method: 'POST',
    headers: { 'x-affimatik-staging-key': gate, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await response.json();
  return { status: response.status, data };
}
const registered = await call('/api/auth/register', { email, password, fullName: 'Neon QA', acceptedTerms: true, purchaseIntent: 'launch_pack' });
console.log(JSON.stringify({ step: 'register', status: registered.status, success: registered.data.success, emailVerificationPending: registered.data.emailVerificationPending, emailDeliveryPending: registered.data.emailDeliveryPending, error: registered.data.error }));
if (registered.status !== 200 || !registered.data.user?.userId) process.exit(1);
const id = registered.data.user.userId;
const before = await call('/api/auth/session', { email, password });
console.log(JSON.stringify({ step: 'login_before_verification', status: before.status, code: before.data.code }));
if (before.status !== 403) process.exit(1);
const client = new pg.Client({ connectionString: dbUrl, ssl: { rejectUnauthorized: true } });
await client.connect();
try {
  for (const purpose of ['verify', 'reset']) {
    const token = randomBytes(32).toString('hex');
    const digest = createHash('sha256').update(token).digest('hex');
    await client.query(`INSERT INTO affimatik_auth.action_tokens(token_hash,user_id,purpose,expires_at)
      VALUES($1,$2,$3,now()+interval '10 minutes')`, [digest, id, purpose]);
    const result = purpose === 'verify'
      ? await call('/api/auth/neon-verify', { token })
      : await call('/api/auth/update-password', { accessToken: token, password: nextPassword });
    console.log(JSON.stringify({ step: purpose, status: result.status, success: result.data.success, error: result.data.error }));
    if (result.status !== 200 || !result.data.success) process.exitCode = 1;
  }
  const duplicate = await call('/api/auth/register', { email, password, fullName: 'Neon QA', acceptedTerms: true });
  const oldLogin = await call('/api/auth/session', { email, password });
  const newLogin = await call('/api/auth/session', { email, password: nextPassword });
  const wallet = await client.query('SELECT balance,reserved_balance FROM public.credit_wallets WHERE workspace_id=$1', [registered.data.user.workspaceId]);
  console.log(JSON.stringify({ step: 'final', duplicateStatus: duplicate.status, oldPasswordStatus: oldLogin.status,
    newPasswordStatus: newLogin.status, walletCount: wallet.rows.length, balance: wallet.rows[0]?.balance }));
  if (duplicate.status !== 409 || oldLogin.status !== 401 || newLogin.status !== 200 || wallet.rows.length !== 1 || Number(wallet.rows[0].balance) !== 0) process.exitCode = 1;
} finally { await client.end(); }
