import pg from 'pg';

const uri = process.env.AFFIMATIK_NEON_TRIAL_DATABASE_URL;
if (!uri) throw new Error('Neon trial connection required.');
const url = new URL(uri);
if (url.username !== 'neondb_owner' || !url.hostname.endsWith('.aws.neon.tech') || url.pathname !== '/neondb') {
  throw new Error('Unexpected trial destination.');
}
const client = new pg.Client({ host: url.hostname, user: decodeURIComponent(url.username),
  password: decodeURIComponent(url.password), database: 'neondb', port: Number(url.port || 5432),
  ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 15000 });
let inTransaction = false;
try {
  await client.connect();
  await client.query('BEGIN'); inTransaction = true;
  const roles = (await client.query(`SELECT rolname, rolbypassrls FROM pg_roles
    WHERE rolname IN ('service_role','authenticator','authenticated') ORDER BY rolname`)).rows;
  const memberships = (await client.query(`SELECT r.rolname AS role, m.rolname AS member
    FROM pg_auth_members am JOIN pg_roles r ON r.oid=am.roleid
    JOIN pg_roles m ON m.oid=am.member
    WHERE r.rolname='service_role' AND m.rolname='authenticator'`)).rows;
  let canGrantBypassRls = false;
  try {
    await client.query('SAVEPOINT bypass_probe');
    await client.query('ALTER ROLE service_role BYPASSRLS');
    canGrantBypassRls = true;
    await client.query('ROLLBACK TO SAVEPOINT bypass_probe');
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT bypass_probe');
  }
  await client.query('ROLLBACK'); inTransaction = false;
  console.log(JSON.stringify({ roles, memberships, canGrantBypassRls,
    probeChangedDatabase: false }));
} finally {
  if (inTransaction) await client.query('ROLLBACK').catch(() => undefined);
  await client.end().catch(() => undefined);
}
