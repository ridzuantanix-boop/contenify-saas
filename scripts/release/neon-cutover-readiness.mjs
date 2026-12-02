import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { decryptArchiveStream, sha256File } from './archive-crypto.mjs';

const directory = process.argv[2];
const key = Buffer.from(process.env.AFFIMATIK_BACKUP_AES_KEY || '', 'base64');
if (!directory || key.length !== 32) throw new Error('Snapshot directory and backup key are required.');
const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
const archive = join(directory, manifest.archive.file);
if (await sha256File(archive) !== manifest.archive.encryptedSha256) {
  throw new Error('Encrypted snapshot checksum mismatch.');
}

const counts = { authUsers: 0, passwordHashes: 0, productImages: 0, avatars: 0,
  backgrounds: 0, completedVideos: 0, completedVideosWithoutR2: 0, storageMetadata: 0 };
const reader = createInterface({ input: decryptArchiveStream(archive, key), crlfDelay: Infinity });
for await (const line of reader) {
  const record = JSON.parse(line);
  if (record.kind === 'header') continue;
  const table = `${record.schema}.${record.table}`;
  const row = record.data;
  if (table === 'auth.users') {
    counts.authUsers++;
    if (typeof row.encrypted_password === 'string' && /^\$2[aby]\$/.test(row.encrypted_password)) counts.passwordHashes++;
  }
  if (table === 'public.product_images') counts.productImages++;
  if (table === 'public.avatars') counts.avatars++;
  if (table === 'public.background_assets') counts.backgrounds++;
  if (table === 'public.video_jobs' && row.status === 'COMPLETED') {
    counts.completedVideos++;
    if (!row.result_video_r2_key) counts.completedVideosWithoutR2++;
  }
  if (table === 'storage.objects') counts.storageMetadata++;
}
console.log(JSON.stringify({ ...counts, storageObjectBytesInSnapshot: false,
  productionCutoverReady: false,
  blockers: ['Login remains bound to Supabase Auth', 'REST and RPC calls remain bound to Supabase',
    'Customer image bytes are unavailable while Supabase Storage returns HTTP 402'] }));
