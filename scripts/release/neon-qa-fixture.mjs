import pg from 'pg';
import { hash } from 'bcryptjs';
import { randomUUID } from 'node:crypto';

const uri = process.env.AFFIMATIK_NEON_QA_DATABASE_URL;
const email = process.env.AFFIMATIK_NEON_QA_EMAIL;
const password = process.env.AFFIMATIK_NEON_QA_PASSWORD;
if (!uri || !email || !password || !email.endsWith('@example.com') || password.length < 20) {
  throw new Error('Isolated QA fixture configuration missing.');
}
const url = new URL(uri);
if (url.protocol !== 'postgresql:' || url.username !== 'neondb_owner' ||
    !/^ep-cold-bonus-biu4ucj3(?:-pooler)?\./.test(url.hostname) || url.pathname !== '/neondb') {
  throw new Error('Refusing fixture creation outside the isolated QA branch.');
}
const id = randomUUID();
const client = new pg.Client({ connectionString: uri, ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 15000 });
let open = false;
try {
  await client.connect();
  await client.query('BEGIN'); open = true;
  await client.query(`INSERT INTO affimatik_auth.users(id,email,email_confirmed_at,encrypted_password)
    VALUES ($1,$2,now(),$3)`, [id, email, await hash(password, 10)]);
  const provision = (await client.query(`SELECT public.provision_pending_checkout_account_atomic(
    $1::uuid,$2::text,'Neon Restore QA'::text,''::text) AS result`, [id, email])).rows[0].result;
  if (provision?.success !== true || !provision.workspace_id) throw new Error('QA account provisioning failed.');
  const grant = (await client.query(`SELECT public.admin_adjust_credits_atomic(
    $1::uuid,30,'Isolated mock-video QA','codex-qa@example.com') AS result`, [provision.workspace_id])).rows[0].result;
  if (grant?.success !== true) throw new Error('QA test-credit allocation failed.');
  await client.query('COMMIT'); open = false;
  console.log(JSON.stringify({ qaAccountCreated: true, userId: id, workspaceId: provision.workspace_id, testCredits: 30 }));
} finally {
  if (open) await client.query('ROLLBACK').catch(() => undefined);
  await client.end().catch(() => undefined);
}
