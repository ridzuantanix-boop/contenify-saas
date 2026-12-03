import pg from 'pg';

const uri = process.env.AFFIMATIK_NEON_TRIAL_DATABASE_URL;
const commit = process.argv.includes('--commit');
if (!uri) throw new Error('Neon connection missing.');
const url = new URL(uri);
if (url.protocol !== 'postgresql:' || url.username !== 'neondb_owner' ||
    !url.hostname.endsWith('.aws.neon.tech') || url.pathname !== '/neondb') {
  throw new Error('Unexpected Neon destination.');
}
if (commit && process.env.AFFIMATIK_NEON_AUTHZ_OWNER_APPROVED !== 'true') {
  throw new Error('Explicit owner approval for the Data API role grant is required.');
}
const client = new pg.Client({ connectionString: uri, ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 15000 });
let open = false;
try {
  await client.connect();
  await client.query('BEGIN'); open = true;
  const roles = (await client.query(`SELECT rolname, rolbypassrls FROM pg_roles
    WHERE rolname IN ('service_role','authenticator') ORDER BY rolname`)).rows;
  if (roles.length !== 2 || !roles.find(row => row.rolname === 'service_role' && row.rolbypassrls)) {
    throw new Error('Expected service_role BYPASSRLS and authenticator roles are missing.');
  }
  await client.query('GRANT service_role TO authenticator');
  await client.query('GRANT USAGE ON SCHEMA public TO service_role');
  await client.query('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO service_role');
  await client.query('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO service_role');
  await client.query('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role');
  const membership = (await client.query(`SELECT 1 FROM pg_auth_members am
    JOIN pg_roles child ON child.oid=am.roleid
    JOIN pg_roles parent ON parent.oid=am.member
    WHERE child.rolname='service_role' AND parent.rolname='authenticator'`)).rowCount === 1;
  if (!membership) throw new Error('Data API role membership verification failed.');
  if (commit) await client.query('COMMIT'); else await client.query('ROLLBACK');
  open = false;
  console.log(JSON.stringify({ mode: commit ? 'COMMITTED' : 'ROLLED_BACK',
    role: 'service_role', grantedTo: 'authenticator', verified: membership }));
} finally {
  if (open) await client.query('ROLLBACK').catch(() => undefined);
  await client.end().catch(() => undefined);
}
