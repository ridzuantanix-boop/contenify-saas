import pg from 'pg';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { encryptArchive, verifyArchive } from './archive-crypto.mjs';

const password = process.env.AFFIMATIK_SOURCE_DB_PASSWORD;
const key = Buffer.from(process.env.AFFIMATIK_BACKUP_AES_KEY || '', 'base64');
if (!password || key.length !== 32) throw new Error('Source password or AES key missing.');
const client = new pg.Client({
  host: 'aws-0-ap-northeast-1.pooler.supabase.com', port: 5432,
  user: 'postgres.oudxnvazrdmnxdndpgmy', password, database: 'postgres',
  ssl: { ca: readFileSync('output/release/tools/supabase-prod-ca-2021.crt'), rejectUnauthorized: true },
  connectionTimeoutMillis: 15000,
});
const directory = resolve('output/release/backups', new Date().toISOString().replace(/[:.]/g, '-'));
mkdirSync(directory, {recursive:true});
let inTransaction = false;
try {
  await client.connect();
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  inTransaction = true;
  const tables = (await client.query(`SELECT n.nspname AS schema, c.relname AS table
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r','p') AND n.nspname IN ('auth','public','storage')
    AND NOT c.relispartition ORDER BY n.nspname,c.relname`)).rows;
  const counts = [];
  async function* lines() {
    yield Buffer.from(JSON.stringify({kind:'header',format:'affimatik-db-jsonl-v1',createdAt:new Date().toISOString()})+'\n');
    for (const entry of tables) {
      const quoted = `"${entry.schema}"."${entry.table}"`;
      const rows = (await client.query(`SELECT row_to_json(t)::text AS data FROM ${quoted} AS t`)).rows;
      const hash = createHash('sha256');
      for (const row of rows) {
        const record = JSON.stringify({schema:entry.schema,table:entry.table,data:JSON.parse(row.data)})+'\n';
        hash.update(record);
        yield Buffer.from(record);
      }
      counts.push({schema:entry.schema,table:entry.table,rows:rows.length,sha256:hash.digest('hex')});
    }
  }
  const file = join(directory,'source-database.jsonl.enc');
  const archive = await encryptArchive(Readable.from(lines()),file,key);
  await verifyArchive(file,key,archive);
  await client.query('ROLLBACK');
  inTransaction = false;
  const manifest = {createdAt:new Date().toISOString(),format:'affimatik-db-jsonl-v1',
    note:'Database rows only; Supabase Storage object bytes are not included.',
    tables:counts,archive:{file:'source-database.jsonl.enc',...archive}};
  writeFileSync(join(directory,'manifest.json'),JSON.stringify(manifest,null,2));
  console.log(JSON.stringify({verified:true,directory,tables:counts.length,
    rows:counts.reduce((n,x)=>n+x.rows,0),encryptedBytes:archive.encryptedBytes,
    archiveSha256:archive.encryptedSha256,includesStorageBytes:false}));
} finally {
  if (inTransaction) await client.query('ROLLBACK').catch(()=>{});
  await client.end().catch(()=>{});
}
