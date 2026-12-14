import pg from 'pg';

const connectionString = process.env.AFFIMATIK_NEON_TRIAL_DATABASE_URL;
const apply = process.argv.includes('--apply');
if (!connectionString) throw new Error('Neon database connection is missing.');
const parsed = new URL(connectionString);
if (parsed.protocol !== 'postgresql:' || parsed.username !== 'neondb_owner' || !parsed.hostname.endsWith('.aws.neon.tech')) {
  throw new Error('Refusing an unexpected database destination.');
}

const client = new pg.Client({
  host: parsed.hostname,
  port: Number(parsed.port || 5432),
  user: decodeURIComponent(parsed.username),
  password: decodeURIComponent(parsed.password),
  database: parsed.pathname.slice(1),
  ssl: { rejectUnauthorized: true },
  connectionTimeoutMillis: 15_000,
  statement_timeout: 15_000,
});

try {
  await client.connect();
  await client.query('BEGIN');
  await client.query("SET LOCAL lock_timeout = '5s'");
  // Admission inserts into video_jobs before nextval(). This lock allows
  // in-flight admissions to finish and prevents new ones during alignment.
  await client.query('LOCK TABLE public.video_jobs IN SHARE ROW EXCLUSIVE MODE');
  const state = (await client.query(`
    SELECT (SELECT COALESCE(MAX(queue_sequence), 0) FROM public.video_jobs) AS max_job_sequence,
           last_value AS sequence_last_value, is_called
    FROM public.video_job_queue_sequence
  `)).rows[0];
  const maximum = BigInt(state.max_job_sequence);
  const last = BigInt(state.sequence_last_value);
  const next = state.is_called ? last + 1n : last;
  const needsRepair = next <= maximum;
  if (apply && needsRepair) {
    await client.query("SELECT setval('public.video_job_queue_sequence', $1::bigint, true)", [maximum.toString()]);
  }
  await client.query(apply ? 'COMMIT' : 'ROLLBACK');
  console.log(JSON.stringify({
    database: parsed.pathname.slice(1),
    maxJobSequence: maximum.toString(),
    sequenceLastValue: last.toString(),
    sequenceWasCalled: state.is_called,
    nextSequenceBeforeRepair: next.toString(),
    repairNeeded: needsRepair,
    repaired: apply && needsRepair,
    nextSequenceAfterRepair: apply && needsRepair ? (maximum + 1n).toString() : next.toString(),
  }));
} catch (error) {
  await client.query('ROLLBACK').catch(() => {});
  throw error;
} finally {
  await client.end().catch(() => {});
}
