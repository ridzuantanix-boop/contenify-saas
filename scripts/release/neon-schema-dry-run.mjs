import pg from 'pg';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';

const value = process.env.AFFIMATIK_NEON_TRIAL_DATABASE_URL;
if (!value) throw new Error('Neon trial connection is missing.');
const url = new URL(value);
if (url.protocol !== 'postgresql:' || url.username !== 'neondb_owner' || !url.hostname.endsWith('.aws.neon.tech')) {
  throw new Error('Refusing an unexpected database destination.');
}
const config = {
  host: url.hostname,
  port: Number(url.port || 5432),
  user: decodeURIComponent(url.username),
  password: decodeURIComponent(url.password),
  ssl: { rejectUnauthorized: true },
  connectionTimeoutMillis: 15_000,
};
const probeDatabase = 'affimatik_schema_probe';
const admin = new pg.Client({ ...config, database: url.pathname.slice(1) });
await admin.connect();
try {
  const exists = (await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [probeDatabase])).rowCount > 0;
  if (!exists) await admin.query(`CREATE DATABASE ${probeDatabase}`);
} finally {
  await admin.end();
}
const client = new pg.Client({ ...config, database: probeDatabase });
const migrationDir = resolve('supabase/migrations');
const files = (await readdir(migrationDir)).filter(name => /^\d+.*\.sql$/.test(name)).sort();
let reached = 0;
try {
  await client.connect();
  const existing = (await client.query(`SELECT to_regclass('public.workspaces') AS table_name`)).rows[0].table_name;
  if (existing) throw new Error('Schema probe database already contains application tables.');
  await client.query('BEGIN');
  await client.query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN CREATE ROLE postgres NOLOGIN; END IF;
  END $$;`);
  // Transaction-local stand-in: Neon reserves its auth schema.
  await client.query(`CREATE SCHEMA IF NOT EXISTS affimatik_auth;
    CREATE TABLE IF NOT EXISTS affimatik_auth.users (
      id uuid PRIMARY KEY, email text, email_confirmed_at timestamptz
    );
    CREATE OR REPLACE FUNCTION affimatik_auth.uid() RETURNS uuid LANGUAGE sql STABLE
      AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;`);
  for (const name of files) {
    try {
      const sql = (await readFile(resolve(migrationDir, name), 'utf8'))
        .replace(/\bauth\./g, 'affimatik_auth.')
        .replace(/^\s*(?:BEGIN|COMMIT|ROLLBACK)\s*;\s*$/gim, '');
      await client.query(sql);
      reached += 1;
    } catch (error) {
      console.log(JSON.stringify({ status: 'INCOMPATIBLE', passed: reached, firstFailedMigration: name,
        code: error.code || null, message: error.message?.slice(0, 300) }));
      process.exitCode = 1;
      break;
    }
  }
  if (reached === files.length) console.log(JSON.stringify({ status: 'SCHEMA_SQL_COMPATIBLE', passed: reached }));
} finally {
  await client.query('ROLLBACK').catch(() => {});
  const after = await client.query(`SELECT to_regclass('public.workspaces') AS app_table`).catch(() => null);
  if (after) console.log(JSON.stringify({ rollbackVerified: after.rows[0].app_table === null }));
  await client.end().catch(() => {});
}
