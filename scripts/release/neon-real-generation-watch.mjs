import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

const base = 'https://affimatik-neon-restore-staging.nanotiva-garden.workers.dev';
const ledgerPath = resolve('output/release/neon-real-generation-qa-ledger.json');
const mp4Path = resolve('output/release/neon-real-generation-qa.mp4');
const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
if (ledger.request?.clientRequestId && ledger.jobId && ledger.providerTaskId && ledger.state !== 'RECONCILE_REQUIRED') {
  const gate = process.env.AFFIMATIK_STAGING_GATE_SECRET;
  const email = process.env.AFFIMATIK_NEON_QA_EMAIL;
  const password = process.env.AFFIMATIK_NEON_QA_PASSWORD;
  const key = process.env.NEXABOT_API_KEY;
  if (!gate || !email || !password || !key) throw new Error('QA secrets missing');
  const login = await fetch(base + '/api/auth/session', { method: 'POST',
    headers: { 'x-affimatik-staging-key': gate, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }) });
  if (!login.ok) throw new Error(`QA login HTTP ${login.status}`);
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new Error('QA session missing');
  const headers = { 'x-affimatik-staging-key': gate, cookie };
  for (let n = 0; n < 75; n++) {
    const response = await fetch(base + `/api/jobs?jobId=${ledger.jobId}`, { headers });
    const data = await response.json().catch(() => ({}));
    const sample = { at: new Date().toISOString(), httpStatus: response.status, status: data.status || null,
      rawStatus: typeof data.rawStatus === 'string' ? data.rawStatus.slice(0, 120) : null,
      error: typeof data.error === 'string' ? data.error.slice(0, 220) : null };
    ledger.pollHistory ||= [];
    ledger.pollHistory.push(sample);
    ledger.lastObserved = sample;
    writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
    console.log(JSON.stringify({ poll: n, ...sample }));
    if (data.status === 'COMPLETED') {
      const path = data.output?.videoUrl || `/api/videos/${ledger.jobId}/stream`;
      const video = await fetch(new URL(path, base), { headers });
      if (!video.ok || !String(video.headers.get('content-type') || '').includes('video')) {
        throw new Error(`Completed job MP4 stream unavailable: HTTP ${video.status}`);
      }
      const bytes = Buffer.from(await video.arrayBuffer());
      if (bytes.length < 100_000 || bytes.toString('ascii', 4, 8) !== 'ftyp') throw new Error('Returned video is not a plausible MP4');
      mkdirSync(resolve('output/release'), { recursive: true });
      writeFileSync(mp4Path, bytes);
      const credits = await fetch('https://nexabot.id/api/v1/credits', { headers: { Authorization: `Bearer ${key}`, 'x-api-key': key } });
      const creditData = await credits.json().catch(() => ({}));
      ledger.state = 'COMPLETED_MP4_SAVED';
      ledger.completedAt = new Date().toISOString();
      ledger.mp4Path = mp4Path;
      ledger.mp4Bytes = bytes.length;
      ledger.mp4Sha256 = createHash('sha256').update(bytes).digest('hex');
      ledger.balanceAfter = credits.ok ? Number(creditData.credit) : null;
      ledger.actualSupplierDebit = Number.isFinite(ledger.balanceAfter)
        ? Number((ledger.balanceBefore - ledger.balanceAfter).toFixed(4)) : null;
      writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
      console.log(JSON.stringify({ result: 'COMPLETED_MP4_SAVED', mp4Path, bytes: bytes.length,
        sha256: ledger.mp4Sha256, balanceAfter: ledger.balanceAfter, debit: ledger.actualSupplierDebit }));
      process.exit(0);
    }
    if (data.status === 'FAILED' || data.status === 'REJECTED') {
      ledger.state = 'FAILED_NO_RETRY';
      writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
      process.exit(1);
    }
    await new Promise(resolve => setTimeout(resolve, 8000));
  }
  ledger.state = 'STILL_PENDING_NO_RETRY';
  writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
  process.exitCode = 2;
} else {
  throw new Error('Ledger is ambiguous or has no accepted provider task; reconcile before polling');
}
