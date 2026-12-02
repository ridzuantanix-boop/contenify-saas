import pg from 'pg';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createInterface } from 'node:readline';
import { decryptArchiveStream, sha256File } from './archive-crypto.mjs';

const directory = process.argv[2];
const commit = process.argv.includes('--commit');
if (!directory) throw new Error('Snapshot directory required.');
const key = Buffer.from(process.env.AFFIMATIK_BACKUP_AES_KEY || '', 'base64');
const uri = process.env.AFFIMATIK_NEON_TRIAL_DATABASE_URL;
if (key.length !== 32 || !uri) throw new Error('Backup key or Neon trial connection missing.');
const url = new URL(uri);
if (url.username !== 'neondb_owner' || !url.hostname.endsWith('.aws.neon.tech') || url.pathname !== '/neondb') {
  throw new Error('Unexpected migration destination.');
}
const client = new pg.Client({host:url.hostname,port:Number(url.port || 5432),
  user:decodeURIComponent(url.username),password:decodeURIComponent(url.password),database:'neondb',
  ssl:{rejectUnauthorized:true},connectionTimeoutMillis:15000});
const manifest = JSON.parse(readFileSync(join(directory,'manifest.json'),'utf8'));
const archivePath = resolve(directory,manifest.archive.file);
if (await sha256File(archivePath) !== manifest.archive.encryptedSha256) throw new Error('Encrypted snapshot hash mismatch.');
const records = new Map();
const lineReader = createInterface({input:decryptArchiveStream(archivePath,key),crlfDelay:Infinity});
for await (const line of lineReader) {
  const row = JSON.parse(line);
  if (row.kind === 'header') continue;
  const name = `${row.schema}.${row.table}`;
  if (!records.has(name)) records.set(name,[]);
  records.get(name).push(row.data);
}
for (const table of manifest.tables) {
  const rows=records.get(`${table.schema}.${table.table}`) || [];
  if (rows.length !== table.rows) throw new Error(`Snapshot row count mismatch: ${table.schema}.${table.table}`);
  const hash=createHash('sha256');
  for (const row of rows) hash.update(JSON.stringify({schema:table.schema,table:table.table,data:row})+'\n');
  if (hash.digest('hex') !== table.sha256) throw new Error(`Snapshot data hash mismatch: ${table.schema}.${table.table}`);
}
const publicTables=manifest.tables.filter(t=>t.schema==='public');
function quote(name) { return `"${name.replaceAll('"','""')}"`; }
let inTransaction=false;
try {
  await client.connect();
  const tableNames=new Set(publicTables.map(t=>t.table));
  const dependencies=new Map([...tableNames].map(name=>[name,new Set()]));
  const edges=(await client.query(`SELECT child.relname AS child, parent.relname AS parent,
    array_agg(attribute.attname::text ORDER BY column_key.ordinality) AS columns
    FROM pg_constraint constraint_row
    JOIN pg_class child ON child.oid=constraint_row.conrelid
    JOIN pg_namespace child_ns ON child_ns.oid=child.relnamespace
    JOIN pg_class parent ON parent.oid=constraint_row.confrelid
    JOIN pg_namespace parent_ns ON parent_ns.oid=parent.relnamespace
    JOIN unnest(constraint_row.conkey) WITH ORDINALITY AS column_key(attnum,ordinality) ON true
    JOIN pg_attribute attribute ON attribute.attrelid=child.oid AND attribute.attnum=column_key.attnum
    WHERE constraint_row.contype='f' AND child_ns.nspname='public' AND parent_ns.nspname='public'
    GROUP BY child.relname,parent.relname,constraint_row.oid`)).rows;
  const deferred=new Map([
    ['profiles',new Set(['referred_by_affiliate_id'])],
    ['affiliate_partners',new Set(['qualification_order_id'])],
  ]);
  for (const edge of edges) {
    if (!tableNames.has(edge.child) || !tableNames.has(edge.parent) || edge.child===edge.parent) continue;
    if (edge.columns.every(col=>deferred.get(edge.child)?.has(col))) continue;
    dependencies.get(edge.child).add(edge.parent);
  }
  const order=[];
  while (dependencies.size) {
    const ready=[...dependencies].filter(([,parents])=>[...parents].every(parent=>!dependencies.has(parent))).map(([name])=>name);
    if (!ready.length) throw new Error(`Non-deferable FK cycle: ${[...dependencies.keys()].join(',')}`);
    for (const name of ready) { order.push(name); dependencies.delete(name); }
  }
  await client.query('BEGIN'); inTransaction=true;
  await client.query(`SET LOCAL statement_timeout='90s'`);
  const expectedSeeds=new Map([['fomo_campaigns',1],['prompt_presets',30],
    ['provider_cost_registry',1],['system_settings',7]]);
  for (const name of order) {
    const existing=Number((await client.query(`SELECT count(*) AS n FROM public.${quote(name)}`)).rows[0].n);
    if (existing && expectedSeeds.get(name)!==existing) throw new Error(`Unexpected destination data: ${name}`);
  }
  if (Number((await client.query('SELECT count(*) AS n FROM affimatik_auth.users')).rows[0].n)) {
    throw new Error('Destination auth stub is not empty.');
  }
  for (const name of [...order].reverse()) if (expectedSeeds.has(name)) {
    await client.query(`DELETE FROM public.${quote(name)}`);
  }
  for (const name of order) await client.query(`ALTER TABLE public.${quote(name)} DISABLE TRIGGER USER`);
  const authRows=(records.get('auth.users') || []).map(({id,email,email_confirmed_at})=>({id,email,email_confirmed_at}));
  if (authRows.length) await client.query(`INSERT INTO affimatik_auth.users (id,email,email_confirmed_at)
    SELECT id,email,email_confirmed_at FROM jsonb_populate_recordset(NULL::affimatik_auth.users,$1::jsonb)`,[JSON.stringify(authRows)]);
  for (const name of order) {
    const rows=(records.get(`public.${name}`)||[]).map(row=>({...row}));
    for (const row of rows) for (const column of deferred.get(name)||[]) if (column in row) row[column]=null;
    if (!rows.length) continue;
    const columns=(await client.query(`SELECT column_name FROM information_schema.columns WHERE table_schema='public'
      AND table_name=$1 AND is_generated='NEVER' AND is_identity='NO' ORDER BY ordinal_position`,[name])).rows.map(x=>x.column_name);
    const fieldList=columns.map(quote).join(',');
    await client.query(`INSERT INTO public.${quote(name)} (${fieldList})
      SELECT ${fieldList} FROM jsonb_populate_recordset(NULL::public.${quote(name)},$1::jsonb)`,[JSON.stringify(rows)]);
  }
  for (const [table,columns] of deferred) for (const column of columns) {
    for (const row of records.get(`public.${table}`)||[]) if (row[column]!=null) {
      await client.query(`UPDATE public.${quote(table)} SET ${quote(column)}=$1 WHERE id=$2`,[row[column],row.id]);
    }
  }
  for (const name of order) await client.query(`ALTER TABLE public.${quote(name)} ENABLE TRIGGER USER`);
  const mismatches=[];
  const canonical=value=>JSON.stringify(value,(_,v)=>v && !Array.isArray(v) && typeof v==='object'
    ? Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b))) : v);
  for (const entry of publicTables) {
    const actual=Number((await client.query(`SELECT count(*) AS n FROM public.${quote(entry.table)}`)).rows[0].n);
    if (actual!==entry.rows) mismatches.push({table:entry.table,expected:entry.rows,actual});
    if (actual===entry.rows && actual) {
      const targetRows=(await client.query(`SELECT row_to_json(t) AS data FROM public.${quote(entry.table)} t`)).rows;
      const expectedRows=(records.get(`public.${entry.table}`)||[]).map(canonical).sort();
      const receivedRows=targetRows.map(row=>canonical(row.data)).sort();
      if (expectedRows.some((row,index)=>row!==receivedRows[index])) {
        mismatches.push({table:entry.table,reason:'row-content-mismatch'});
      }
    }
  }
  if (mismatches.length) throw new Error(`Row verification failed: ${JSON.stringify(mismatches)}`);
  const authCount=Number((await client.query('SELECT count(*) AS n FROM affimatik_auth.users')).rows[0].n);
  if (authCount!==authRows.length) throw new Error('Auth identity count mismatch.');
  if (commit) await client.query('COMMIT'); else await client.query('ROLLBACK');
  inTransaction=false;
  console.log(JSON.stringify({mode:commit?'COMMITTED':'ROLLED_BACK',tables:order.length,
    publicRows:publicTables.reduce((n,t)=>n+t.rows,0),authUsers:authCount,
    storageBytesMigrated:false,authPasswordsMigrated:false,verifiedRows:true}));
} finally {
  if (inTransaction) await client.query('ROLLBACK').catch(()=>{});
  await client.end().catch(()=>{});
}
