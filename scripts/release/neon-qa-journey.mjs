import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const base = 'https://affimatik-neon-restore-staging.nanotiva-garden.workers.dev';
const gate = process.env.AFFIMATIK_STAGING_GATE_SECRET;
const email = process.env.AFFIMATIK_NEON_QA_EMAIL;
const password = process.env.AFFIMATIK_NEON_QA_PASSWORD;
if (!gate || !email || !password) throw new Error('QA secrets unavailable');
let cookie = '';
async function call(path, init = {}) {
  const response = await fetch(base + path, {
    ...init, headers: { 'x-affimatik-staging-key': gate, ...(cookie ? { cookie } : {}), ...init.headers },
  });
  const set = response.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  const text = await response.text();
  let body; try { body = JSON.parse(text); } catch { body = text.slice(0, 300); }
  return { status: response.status, body };
}

let r = await call('/api/auth/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
console.log(JSON.stringify({ step: 'login', status: r.status, authenticated: Boolean(r.body?.success || r.body?.user), code: r.body?.code, error: r.body?.error }));
if (r.status !== 200) process.exit(1);
r = await call('/api/auth/session');
console.log(JSON.stringify({ step: 'session', status: r.status, authenticated: r.body?.authenticated, balance: r.body?.wallet?.balance, error: r.body?.error }));
if (r.status !== 200 || !r.body?.authenticated) process.exit(1);
if (process.env.AFFIMATIK_QA_EXISTING_JOB_ID) {
  const id = process.env.AFFIMATIK_QA_EXISTING_JOB_ID;
  for (let attempt = 0; attempt < 12; attempt++) {
    r = await call(`/api/jobs?jobId=${encodeURIComponent(id)}`);
    console.log(JSON.stringify({ step: 'job_poll', attempt, status: r.status, jobStatus: r.body?.status, output: r.body?.output?.videoUrl, error: r.body?.error }));
    if (r.body?.status === 'COMPLETED' || r.body?.status === 'FAILED') break;
    await new Promise(resolve => setTimeout(resolve, 3000));
  }
  process.exit(r.body?.status === 'COMPLETED' ? 0 : 1);
}
r = await call('/api/products');
console.log(JSON.stringify({ step: 'products_read', status: r.status, count: r.body?.assets?.length, error: r.body?.error }));
if (r.status !== 200) process.exit(1);
const image = await readFile('public/marketing/proof/vitamin-ce-source.jpg');
const form = new FormData();
form.set('image', new File([image], 'neon-qa-vitamin.jpg', { type: 'image/jpeg' }));
form.set('name', 'Neon QA Vitamin');
form.set('category', 'Kesihatan');
r = await call('/api/products', { method: 'POST', body: form });
console.log(JSON.stringify({ step: 'product_upload', status: r.status, assetId: r.body?.assetId, error: r.body?.error }));
if (![200, 201].includes(r.status) || !r.body?.assetId) process.exit(1);
const assetId = r.body.assetId;
r = await call('/api/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ clientRequestId: randomUUID(), imageAssetId: assetId, styleId: 'NX01', callToAction: 'yellow_bag', provider: 'nexabot' }) });
console.log(JSON.stringify({ step: 'job_submit', status: r.status, jobId: r.body?.jobId || r.body?.job?.id, jobStatus: r.body?.status, error: r.body?.error }));
if (r.status < 200 || r.status >= 300) process.exit(1);
