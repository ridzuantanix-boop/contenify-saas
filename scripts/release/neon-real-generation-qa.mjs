import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

const base = 'https://affimatik-neon-restore-staging.nanotiva-garden.workers.dev';
const ledgerPath = resolve('output/release/neon-real-generation-qa-ledger.json');
const gate = process.env.AFFIMATIK_STAGING_GATE_SECRET;
const email = process.env.AFFIMATIK_NEON_QA_EMAIL;
const password = process.env.AFFIMATIK_NEON_QA_PASSWORD;
const key = process.env.NEXABOT_API_KEY;
if (!gate || !email || !password || !key || !email.endsWith('@example.com')) throw new Error('Isolated QA secrets missing');
const headers = { 'x-affimatik-staging-key': gate };
const login = await fetch(base + '/api/auth/session', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
  body: JSON.stringify({ email, password }) });
if (!login.ok) throw new Error(`QA login HTTP ${login.status}`);
const cookie = login.headers.get('set-cookie')?.split(';')[0];
if (!cookie) throw new Error('QA session cookie missing');
const assetsResponse = await fetch(base + '/api/products', { headers: { ...headers, cookie } });
if (!assetsResponse.ok) throw new Error(`QA product list HTTP ${assetsResponse.status}`);
const assets = (await assetsResponse.json()).assets;
const asset = assets.find(item => item.id === '845def75-a3b5-429b-ba1b-34e247398c8e');
if (!asset?.imageUrl) throw new Error('Original QA product asset unavailable');
const imageResponse = await fetch(new URL(asset.imageUrl, base), { headers: { ...headers, cookie } });
if (!imageResponse.ok) throw new Error(`R2 product read HTTP ${imageResponse.status}`);
const actual = createHash('sha256').update(Buffer.from(await imageResponse.arrayBuffer())).digest('hex');
const expected = createHash('sha256').update(readFileSync('public/marketing/proof/vitamin-ce-source.jpg')).digest('hex');
if (actual !== expected) throw new Error('R2 product bytes differ from the original image');
const balanceResponse = await fetch('https://nexabot.id/api/v1/credits', { headers: { Authorization: `Bearer ${key}`, 'x-api-key': key } });
const balanceData = await balanceResponse.json().catch(() => ({}));
const balance = Number(balanceData.credit);
if (!balanceResponse.ok || !Number.isFinite(balance) || balance < 0.30) throw new Error('Supplier balance unavailable or below 0.30 credit');
if (existsSync(ledgerPath)) throw new Error('Submission ledger already exists; reconcile it instead of resubmitting');
const config = { styleId: 'NX01', imageAssetId: asset.id, callToAction: 'yellow_bag', provider: 'nexabot', clientRequestId: randomUUID() };
console.log(JSON.stringify({ preflight: 'PASS', imageSha256: actual, balance, maxSupplierCost: 0.30,
  styleId: config.styleId, imageAssetId: config.imageAssetId, provider: config.provider, mode: process.argv.includes('--submit') ? 'submit_once' : 'read_only' }));
if (!process.argv.includes('--submit')) process.exit(0);
mkdirSync(resolve('output/release'), { recursive: true });
const ledger = { test: 'Neon R2 real-provider QA', submittedAt: new Date().toISOString(), state: 'SUBMISSION_INTENT',
  balanceBefore: balance, maxSupplierCost: 0.30, imageSha256: actual, request: config };
writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2), { flag: 'wx' });
try {
  const response = await fetch(base + '/api/jobs', { method: 'POST', headers: { ...headers, cookie, Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify(config) });
  const body = await response.json().catch(() => ({}));
  Object.assign(ledger, { responseAt: new Date().toISOString(), httpStatus: response.status,
    jobId: body.jobId || null, providerTaskId: body.providerTaskId || null,
    jobStatus: body.status || null, error: body.error || null,
    state: response.ok ? 'SUBMITTED_OR_QUEUED' : 'RECONCILE_REQUIRED' });
  writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
  console.log(JSON.stringify({ httpStatus: response.status, jobId: ledger.jobId, providerTaskId: ledger.providerTaskId,
    jobStatus: ledger.jobStatus, error: ledger.error }));
  if (!response.ok) process.exitCode = 1;
} catch (error) {
  ledger.state = 'RECONCILE_REQUIRED';
  ledger.error = error instanceof Error ? error.message : String(error);
  writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
  throw error;
}
