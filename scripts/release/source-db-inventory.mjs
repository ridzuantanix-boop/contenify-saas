import pg from 'pg';
import { readFileSync } from 'node:fs';

const password = process.env.AFFIMATIK_SOURCE_DB_PASSWORD;
if (!password) throw new Error('Source database credential missing.');
const client = new pg.Client({
  host: 'aws-0-ap-northeast-1.pooler.supabase.com', port: 5432,
  user: 'postgres.oudxnvazrdmnxdndpgmy', password, database: 'postgres',
  ssl: { ca: readFileSync('output/release/tools/supabase-prod-ca-2021.crt'), rejectUnauthorized: true },
  connectionTimeoutMillis: 15000,
});
try {
  await client.connect();
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const tables = (await client.query(`SELECT n.nspname AS schema, c.relname AS table,
    pg_total_relation_size(c.oid) AS bytes
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r','p') AND n.nspname IN ('auth','public','storage')
    ORDER BY n.nspname, c.relname`)).rows;
  let totalRows = 0;
  for (const entry of tables) {
    const name = `"${entry.schema}"."${entry.table}"`;
    entry.rows = Number((await client.query(`SELECT count(*) AS n FROM ${name}`)).rows[0].n);
    totalRows += entry.rows;
  }
  const totals = Object.fromEntries(['auth','public','storage'].map(schema => [schema, {
    tables: tables.filter(t => t.schema === schema).length,
    rows: tables.filter(t => t.schema === schema).reduce((n,t) => n+t.rows,0),
    bytes: tables.filter(t => t.schema === schema).reduce((n,t) => n+Number(t.bytes),0),
  }]));
  console.log(JSON.stringify({ totals, totalRows,
    publicTables: tables.filter(t => t.schema === 'public').map(({table,rows}) => ({table,rows})),
    storageTables: tables.filter(t => t.schema === 'storage' && t.rows).map(({table,rows}) => ({table,rows})),
  }));
  await client.query('ROLLBACK');
} finally { await client.end().catch(() => {}); }
