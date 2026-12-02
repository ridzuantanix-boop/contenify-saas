import { neon } from '@neondatabase/serverless';

const uri = process.env.AFFIMATIK_NEON_TRIAL_DATABASE_URL;
if (!uri) throw new Error('Neon trial connection required.');
const parsed = new URL(uri);
if (parsed.username !== 'neondb_owner' || !parsed.hostname.endsWith('.aws.neon.tech') || parsed.pathname !== '/neondb') {
  throw new Error('Unexpected trial destination.');
}
const sql = neon(uri);
const rows = await sql`SELECT
  (SELECT count(*)::int FROM affimatik_auth.users WHERE encrypted_password IS NOT NULL) AS login_hashes,
  (SELECT count(*)::int FROM public.credit_wallets) AS wallets,
  (SELECT count(*)::int FROM public.video_jobs) AS jobs`;
if (rows.length !== 1 || rows[0].login_hashes !== 80 || rows[0].wallets !== 79 || rows[0].jobs !== 198) {
  throw new Error('Neon HTTP data does not match verified trial snapshot.');
}
console.log(JSON.stringify({ neonHttp: 'PASS', authHashes: rows[0].login_hashes,
  wallets: rows[0].wallets, jobs: rows[0].jobs }));
