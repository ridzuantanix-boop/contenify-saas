import pg from 'pg';

const connectionString = process.env.AFFIMATIK_NEON_TRIAL_DATABASE_URL;
if (!connectionString) throw new Error('Neon trial connection is missing.');

const parsed = new URL(connectionString);
if (parsed.protocol !== 'postgresql:' || parsed.username !== 'neondb_owner' || !parsed.hostname.endsWith('.aws.neon.tech')) {
  throw new Error('Refusing an unexpected database destination.');
}

const client = new pg.Client({
  host: parsed.hostname,
  port: Number(parsed.port || 5432),
  user: decodeURIComponent(parsed.username),
  password: decodeURIComponent(parsed.password),
  database: parsed.pathname.slice(1),
  ssl: { rejectUnauthorized: true },
  connectionTimeoutMillis: 15_000,
  statement_timeout: 10_000,
});

try {
  await client.connect();
  const connection = (await client.query(`SELECT current_database() AS database,
    current_user AS role, current_setting('server_version') AS version`)).rows[0];
  const trial = (await client.query(`SELECT balance FROM affimatik_trial.wallet
    WHERE user_id = '00000000-0000-4000-8000-000000000001'`)).rows[0];
  const appState = (await client.query(`SELECT
    (SELECT count(*)::int FROM public.profiles) AS profiles,
    (SELECT count(*)::int FROM public.credit_wallets) AS wallets,
    (SELECT count(*)::int FROM public.video_jobs) AS jobs,
    (SELECT count(*)::int FROM affimatik_auth.users) AS copied_users`)).rows[0];
  if (connection.database !== 'neondb' || connection.role !== 'neondb_owner' || !trial) {
    throw new Error('Unexpected Neon trial state.');
  }
  console.log(JSON.stringify({
    connected: true,
    database: connection.database,
    version: connection.version,
    trialWalletBalance: trial.balance,
    appState,
  }));
} finally {
  await client.end().catch(() => {});
}
