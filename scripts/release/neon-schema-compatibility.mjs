import pg from 'pg';
import { readFileSync } from 'node:fs';

const sourcePassword=process.env.AFFIMATIK_SOURCE_DB_PASSWORD;
const neonUri=process.env.AFFIMATIK_NEON_TRIAL_DATABASE_URL;
if (!sourcePassword || !neonUri) throw new Error('Database credentials missing.');
const source=new pg.Client({host:'aws-0-ap-northeast-1.pooler.supabase.com',port:5432,
  user:'postgres.oudxnvazrdmnxdndpgmy',password:sourcePassword,database:'postgres',
  ssl:{ca:readFileSync('output/release/tools/supabase-prod-ca-2021.crt'),rejectUnauthorized:true},connectionTimeoutMillis:15000});
const target=new pg.Client({connectionString:neonUri,ssl:{rejectUnauthorized:true},connectionTimeoutMillis:15000});
const sql=`SELECT table_schema,table_name,column_name,data_type,is_nullable,
  column_default FROM information_schema.columns
  WHERE table_schema IN ('public','auth','affimatik_auth') ORDER BY table_schema,table_name,ordinal_position`;
try {
  await Promise.all([source.connect(),target.connect()]);
  const [sourceRows,targetRows]=await Promise.all([source.query(sql),target.query(sql)]);
  const targetMap=new Map(targetRows.rows.map(row=>[`${row.table_schema}.${row.table_name}.${row.column_name}`,row]));
  const sourcePublic=sourceRows.rows.filter(row=>row.table_schema==='public');
  const missing=sourcePublic.filter(row=>!targetMap.has(`public.${row.table_name}.${row.column_name}`))
    .map(row=>`${row.table_name}.${row.column_name}`);
  const sourceTables=new Set(sourcePublic.map(row=>row.table_name));
  const targetTables=new Set(targetRows.rows.filter(row=>row.table_schema==='public').map(row=>row.table_name));
  const absentTables=[...sourceTables].filter(table=>!targetTables.has(table));
  const authStub=targetRows.rows.filter(row=>row.table_schema==='affimatik_auth'&&row.table_name==='users').map(row=>row.column_name);
  console.log(JSON.stringify({sourcePublicTables:sourceTables.size,targetPublicTables:targetTables.size,
    absentTables,missingColumns:missing,authStubColumns:authStub}));
} finally {await Promise.all([source.end().catch(()=>{}),target.end().catch(()=>{})]);}
