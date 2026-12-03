import pg from 'pg';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const CAMPAIGN = 'service_recovery_50_2026_12_03';
const AMOUNT = 50;
const manifestPath = resolve('output/release/paid-service-recovery-50-2026-12-03.json');
const url = process.env.AFFIMATIK_NEON_PRODUCTION_DATABASE_URL;
if (!url) throw new Error('Neon production credential missing');
const destination = new URL(url);
if (destination.protocol !== 'postgresql:' || destination.username !== 'neondb_owner' ||
    !/^ep-dry-moon-bizdf3w4(?:-pooler)?\./.test(destination.hostname) || destination.pathname !== '/neondb') {
  throw new Error('Refusing to run outside the approved AffiMatik Neon production branch');
}
const mode = process.argv[2];
if (!['--prepare', '--simulate', '--apply', '--verify'].includes(mode)) throw new Error('Use --prepare, --simulate, --apply or --verify');
const client = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 15000 });
await client.connect();
const eligibilitySql = `SELECT o.workspace_id, o.user_id, min(o.id::text) AS qualifying_order_id,
  count(*)::int AS settled_orders, w.id AS wallet_id, w.balance, w.reserved_balance,
  w.lifetime_granted
  FROM public.orders o
  JOIN public.credit_wallets w ON w.workspace_id=o.workspace_id
  LEFT JOIN public.workspace_payment_controls pc ON pc.workspace_id=o.workspace_id
  WHERE o.status='PAID' AND o.payment_state='PAYMENT_CONFIRMED'
    AND o.bank_verified_at IS NOT NULL
    AND coalesce(pc.hold_status,'ACTIVE') <> 'PAYMENT_HOLD'
    AND NOT EXISTS (SELECT 1 FROM public.credit_refund_debts d
      WHERE d.workspace_id=o.workspace_id AND d.outstanding_credits>0)
  GROUP BY o.workspace_id,o.user_id,w.id,w.balance,w.reserved_balance,w.lifetime_granted
  ORDER BY o.workspace_id`;
const keyFor = id => `comp50_20261203_${id}`;
const fingerprint = recipients => createHash('sha256').update(
  recipients.map(row => `${row.workspace_id}|${row.user_id}|${row.qualifying_order_id}`).join('\n')).digest('hex');
let inTransaction = false;
try {
  if (mode === '--prepare') {
    if (existsSync(manifestPath)) throw new Error('Campaign manifest already exists; inspect it instead of replacing recipient set');
    const eligible = (await client.query(eligibilitySql)).rows;
    const users = new Set(eligible.map(row => row.user_id));
    if (!eligible.length || users.size !== eligible.length || eligible.some(row => !row.wallet_id)) {
      throw new Error('Paid-user eligibility is ambiguous');
    }
    const manifest = { campaign: CAMPAIGN, amountPerUser: AMOUNT, preparedAt: new Date().toISOString(),
      status: 'PREPARED', recipientCount: eligible.length, recipientFingerprint: fingerprint(eligible),
      recipients: eligible.map(row => ({ workspaceId: row.workspace_id, userId: row.user_id,
        qualifyingOrderId: row.qualifying_order_id, walletId: row.wallet_id,
        openingBalance: Number(row.balance), openingReserved: Number(row.reserved_balance),
        openingLifetimeGranted: Number(row.lifetime_granted), idempotencyKey: keyFor(row.workspace_id) })) };
    mkdirSync(resolve('output/release'), { recursive: true });
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), { flag: 'wx' });
    console.log(JSON.stringify({ mode: 'PREPARED', recipients: eligible.length, totalCredits: eligible.length*AMOUNT,
      fingerprint: manifest.recipientFingerprint, manifestPath }));
  } else {
    if (!existsSync(manifestPath)) throw new Error('Prepare the frozen recipient manifest first');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (manifest.campaign !== CAMPAIGN || manifest.amountPerUser !== AMOUNT ||
        manifest.recipientCount !== manifest.recipients.length || !manifest.recipients.length) throw new Error('Campaign manifest invalid');
    const keys = manifest.recipients.map(row => row.idempotencyKey);
    if (new Set(keys).size !== keys.length || manifest.recipients.some(row => keyFor(row.workspaceId) !== row.idempotencyKey)) {
      throw new Error('Campaign idempotency keys invalid');
    }
    if (mode === '--verify') {
      const rows = (await client.query(`SELECT workspace_id,idempotency_key,amount,reference_type
        FROM public.credit_ledger WHERE idempotency_key=ANY($1::text[])`, [keys])).rows;
      const valid = rows.length === manifest.recipientCount && rows.every(row => row.amount === AMOUNT && row.reference_type === 'ADMIN_ADJUSTMENT');
      console.log(JSON.stringify({ mode: 'VERIFY', expected: manifest.recipientCount, recorded: rows.length,
        valid, totalCredits: rows.reduce((sum,row)=>sum+Number(row.amount),0) }));
      if (!valid) process.exitCode = 1;
    } else {
      await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE'); inTransaction = true;
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [CAMPAIGN]);
      const existing = (await client.query(`SELECT idempotency_key FROM public.credit_ledger
        WHERE idempotency_key=ANY($1::text[])`, [keys])).rows;
      if (existing.length === keys.length) {
        await client.query('ROLLBACK'); inTransaction = false;
        console.log(JSON.stringify({ mode: 'ALREADY_APPLIED', recipients: keys.length, additionalCredits: 0 }));
      } else {
        if (existing.length) throw new Error('Partial campaign ledger detected; manual reconciliation required');
        const current = (await client.query(eligibilitySql)).rows;
        const frozen = new Map(manifest.recipients.map(row => [row.workspaceId, row]));
        const selected = current.filter(row => frozen.has(row.workspace_id));
        if (selected.length !== keys.length || fingerprint(selected) !== manifest.recipientFingerprint) {
          throw new Error('One or more frozen recipients no longer meet settled-payment eligibility');
        }
        // Lock all target wallets in a deterministic order while preserving unrelated accounts.
        const ids = manifest.recipients.map(row => row.workspaceId);
        const locked = (await client.query(`SELECT workspace_id,id,balance,reserved_balance,lifetime_granted
          FROM public.credit_wallets WHERE workspace_id=ANY($1::uuid[]) ORDER BY workspace_id FOR UPDATE`, [ids])).rows;
        if (locked.length !== ids.length) throw new Error('Recipient wallet missing');
        const opening = new Map(locked.map(row => [row.workspace_id, row]));
        for (const recipient of manifest.recipients) {
          const result = (await client.query(`SELECT public.admin_adjust_credits_atomic($1::uuid,$2::int,$3::text,$4::varchar) AS result`,
            [recipient.workspaceId, AMOUNT, 'Bonus pemulihan perkhidmatan AffiMatik 50 kredit', 'admin@affimatik.online'])).rows[0].result;
          if (result?.success !== true || !result.reference_id) throw new Error('Atomic credit adjustment failed');
          const updated = await client.query(`UPDATE public.credit_ledger SET idempotency_key=$1,
            metadata=coalesce(metadata,'{}'::jsonb)||$2::jsonb
            WHERE reference_type='ADMIN_ADJUSTMENT' AND reference_id=$3::uuid AND workspace_id=$4::uuid`,
            [recipient.idempotencyKey, JSON.stringify({ campaign: CAMPAIGN, qualifying_order_id: recipient.qualifyingOrderId,
              owner_authorized: true, amount: AMOUNT }), result.reference_id, recipient.workspaceId]);
          if (updated.rowCount !== 1) throw new Error('Campaign ledger marker missing');
        }
        const closing = (await client.query(`SELECT workspace_id,balance,reserved_balance,lifetime_granted
          FROM public.credit_wallets WHERE workspace_id=ANY($1::uuid[])`, [ids])).rows;
        for (const row of closing) {
          const before = opening.get(row.workspace_id);
          if (!before || Number(row.balance) !== Number(before.balance)+AMOUNT ||
              Number(row.lifetime_granted) !== Number(before.lifetime_granted)+AMOUNT ||
              Number(row.reserved_balance) !== Number(before.reserved_balance)) throw new Error('Wallet integrity check failed');
        }
        if (mode === '--simulate') {
          await client.query('ROLLBACK'); inTransaction = false;
          console.log(JSON.stringify({ mode: 'SIMULATED_AND_ROLLED_BACK', recipients: ids.length,
            expectedCredits: ids.length*AMOUNT }));
        } else {
          await client.query('COMMIT'); inTransaction = false;
          manifest.status = 'APPLIED'; manifest.appliedAt = new Date().toISOString();
          writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
          console.log(JSON.stringify({ mode: 'APPLIED', recipients: ids.length, totalCredits: ids.length*AMOUNT }));
        }
      }
    }
  }
} catch (error) {
  if (inTransaction) await client.query('ROLLBACK').catch(()=>undefined);
  throw error;
} finally { await client.end(); }
