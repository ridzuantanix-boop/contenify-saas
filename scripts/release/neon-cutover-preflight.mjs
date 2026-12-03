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
  const jobs = (await client.query(`SELECT status, count(*)::int AS count, max(updated_at) AS latest_update
    FROM public.video_jobs GROUP BY status ORDER BY status`)).rows;
  const objects = (await client.query(`SELECT
    (SELECT count(*)::int FROM public.product_images) AS product_images,
    (SELECT count(*)::int FROM public.avatars WHERE is_official=false) AS custom_avatars,
    (SELECT count(*)::int FROM public.background_assets) AS custom_backgrounds,
    (SELECT count(*)::int FROM public.credit_wallets) AS wallets,
    (SELECT count(*)::int FROM affimatik_auth.users WHERE encrypted_password IS NOT NULL) AS logins`)).rows[0];
  const activity = (await client.query(`SELECT max(created_at) AS last_order
    FROM public.orders`)).rows[0];
  console.log(JSON.stringify({ jobs, objects, activity, changedData: false }));
} finally {
  await client.end().catch(() => undefined);
}
