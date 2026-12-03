import pg from 'pg';

const uri = process.env.AFFIMATIK_NEON_TRIAL_DATABASE_URL;
const key = process.env.AFFIMATIK_LEGACY_STORAGE_READ_KEY;
const base = process.env.AFFIMATIK_LEGACY_STORAGE_BASE;
if (!uri || !key || !base) throw new Error('Read-only recovery inputs missing.');
const url = new URL(uri);
const storage = new URL(base);
if (url.username !== 'neondb_owner' || !url.hostname.endsWith('.aws.neon.tech') || url.pathname !== '/neondb' ||
    storage.protocol !== 'https:' || !/^[a-z0-9]{20}\.supabase\.co$/.test(storage.hostname)) {
  throw new Error('Unexpected recovery source or destination.');
}
const client = new pg.Client({ connectionString: uri, ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 15000 });
try {
  await client.connect();
  const rows = (await client.query(`SELECT r2_key FROM public.product_images WHERE r2_key IS NOT NULL ORDER BY created_at DESC LIMIT 1`)).rows;
  if (!rows.length) throw new Error('No historical product image to probe.');
  const path = String(rows[0].r2_key).split('/').map(encodeURIComponent).join('/');
  const response = await fetch(`${storage.origin}/storage/v1/object/authenticated/affimatik-assets/${path}`, {
    method: 'HEAD', headers: { apikey: key, Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15000),
  });
  console.log(JSON.stringify({ status: response.status, available: response.ok,
    size: response.headers.get('content-length'), changedData: false }));
} finally {
  await client.end().catch(() => undefined);
}
