import pg from 'pg';
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decryptArchiveStream, sha256File } from './archive-crypto.mjs';

const directory = process.argv[2];
const commit = process.argv.includes('--commit');
const key = Buffer.from(process.env.AFFIMATIK_BACKUP_AES_KEY || '', 'base64');
const connectionString = process.env.AFFIMATIK_NEON_TRIAL_DATABASE_URL;
if (!directory || key.length !== 32 || !connectionString) throw new Error('Trial database, snapshot and key required.');
const url = new URL(connectionString);
if (url.protocol !== 'postgresql:' || url.username !== 'neondb_owner' || !url.hostname.endsWith('.aws.neon.tech') || url.pathname !== '/neondb') {
  throw new Error('Unexpected destination.');
}
const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
const archive = join(directory, manifest.archive.file);
if (await sha256File(archive) !== manifest.archive.encryptedSha256) throw new Error('Snapshot checksum mismatch.');
const hashes = [];
const reader = createInterface({ input: decryptArchiveStream(archive, key), crlfDelay: Infinity });
for await (const line of reader) {
  const record = JSON.parse(line);
  if (record.schema !== 'auth' || record.table !== 'users') continue;
  const { id, encrypted_password: hash } = record.data;
  if (typeof id !== 'string' || typeof hash !== 'string' || !/^\$2[aby]\$\d\d\$/.test(hash)) {
    throw new Error('Unsupported historical password hash.');
  }
  hashes.push({ id, hash });
}
if (hashes.length !== 80 || new Set(hashes.map(row => row.id)).size !== hashes.length) {
  throw new Error('Historical auth identity count mismatch.');
}
const client = new pg.Client({ host: url.hostname, port: Number(url.port || 5432),
  user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), database: 'neondb',
  ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 15000 });
let inTransaction = false;
try {
  await client.connect();
  await client.query('BEGIN'); inTransaction = true;
  await client.query(`SET LOCAL statement_timeout = '30s'`);
  const users = Number((await client.query('SELECT count(*) AS count FROM affimatik_auth.users')).rows[0].count);
  if (users !== hashes.length) throw new Error('Trial identity rows do not match snapshot.');
  await client.query('ALTER TABLE affimatik_auth.users ADD COLUMN IF NOT EXISTS encrypted_password text');
  const existing = Number((await client.query(`SELECT count(*) AS count FROM affimatik_auth.users
    WHERE encrypted_password IS NOT NULL`)).rows[0].count);
  if (existing !== 0 && existing !== hashes.length) throw new Error('Partial auth hash migration detected.');
  if (existing === 0) {
    const result = await client.query(`UPDATE affimatik_auth.users AS target
      SET encrypted_password = source.hash
      FROM jsonb_to_recordset($1::jsonb) AS source(id uuid, hash text)
      WHERE target.id = source.id`, [JSON.stringify(hashes)]);
    if (result.rowCount !== hashes.length) throw new Error('Auth hash update count mismatch.');
  }
  const check = (await client.query(`SELECT count(*)::int AS total,
    count(*) FILTER (WHERE encrypted_password IS NOT NULL)::int AS with_hash
    FROM affimatik_auth.users`)).rows[0];
  if (check.total !== hashes.length || check.with_hash !== hashes.length) throw new Error('Auth hash verification failed.');
  if (commit) { await client.query('COMMIT'); inTransaction = false; }
  else { await client.query('ROLLBACK'); inTransaction = false; }
  console.log(JSON.stringify({ mode: commit ? 'COMMITTED_TO_NEON_TRIAL' : 'ROLLED_BACK',
    identities: check.total, migratedPasswordHashes: check.with_hash, plaintextPasswordsRead: false }));
} finally {
  if (inTransaction) await client.query('ROLLBACK').catch(() => undefined);
  await client.end().catch(() => undefined);
  key.fill(0);
}
