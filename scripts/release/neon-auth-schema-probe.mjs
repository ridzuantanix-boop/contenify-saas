import pg from 'pg';

const uri = process.env.AFFIMATIK_NEON_TRIAL_DATABASE_URL;
if (!uri) throw new Error('Neon connection missing.');
const url = new URL(uri);
if (url.protocol !== 'postgresql:' || url.username !== 'neondb_owner' ||
    !url.hostname.endsWith('.aws.neon.tech') || url.pathname !== '/neondb') {
  throw new Error('Unexpected Neon destination.');
}
const client = new pg.Client({ connectionString: uri, ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 15000 });
try {
  await client.connect();
  const columns = (await client.query(`SELECT column_name, data_type, is_nullable, column_default
    FROM information_schema.columns WHERE table_schema='affimatik_auth' AND table_name='users'
    ORDER BY ordinal_position`)).rows;
  const constraints = (await client.query(`SELECT conname, pg_get_constraintdef(oid) AS definition
    FROM pg_constraint WHERE conrelid='affimatik_auth.users'::regclass ORDER BY conname`)).rows;
  const indexes = (await client.query(`SELECT indexname, indexdef FROM pg_indexes
    WHERE schemaname='affimatik_auth' AND tablename='users' ORDER BY indexname`)).rows;
  console.log(JSON.stringify({ columns, constraints, indexes }));
} finally {
  await client.end().catch(() => undefined);
}
