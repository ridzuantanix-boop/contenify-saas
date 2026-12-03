import { createPrivateKey, sign } from 'node:crypto';

const base = process.env.AFFIMATIK_NEON_DATA_API_URL;
const pem = process.env.AFFIMATIK_NEON_JWT_PRIVATE_KEY;
const audience = process.env.AFFIMATIK_NEON_JWT_AUDIENCE;
if (!base || !pem || !audience) throw new Error('Neon Data API smoke configuration missing.');
const url = new URL(base);
if (url.protocol !== 'https:' || !url.hostname.endsWith('.apirest.c-5.ap-southeast-1.aws.neon.tech') ||
    url.pathname !== '/neondb/rest/v1') throw new Error('Unexpected Neon Data API destination.');

const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const now = Math.floor(Date.now() / 1000);
const unsigned = `${encode({ alg: 'RS256', typ: 'JWT', kid: 'affimatik-neon-v1' })}.${encode({
  iss: 'affimatik.online', aud: audience, sub: 'affimatik-server',
  role: 'service_role', iat: now, exp: now + 120,
})}`;
const token = `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), createPrivateKey(pem)).toString('base64url')}`;

for (const [table, column] of [['credit_wallets', 'workspace_id'], ['video_jobs', 'id'], ['product_images', 'id']]) {
  const response = await fetch(`${base}/${table}?select=${column}&limit=0`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`Neon Data API ${table} failed (HTTP ${response.status}): ${body.slice(0, 180)}`);
  if (!Array.isArray(JSON.parse(body))) throw new Error(`Neon Data API ${table} response shape invalid.`);
  console.log(JSON.stringify({ table, status: response.status, readOnly: true }));
}
