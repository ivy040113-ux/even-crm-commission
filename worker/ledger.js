import { commissionId } from "./commission-engine.js";

const parse = value => typeof value === "string" ? JSON.parse(value) : value;
const statement = (db, sql, ...args) => db.prepare(sql).bind(...args);
const run = (db, sql, ...args) => statement(db, sql, ...args).run();
const all = async (db, sql, ...args) => (await statement(db, sql, ...args).all()).results;
const one = (db, sql, ...args) => statement(db, sql, ...args).first();
const groups = (rows, size = 25) => Array.from({length: Math.ceil(rows.length / size)}, (_, i) => rows.slice(i * size, (i + 1) * size));

function settlementStatus(row) {
  if (row.missing_fx?.length || row.payment_status === "review" || row.exceptions?.length) return "review";
  return row.eligible ? "eligible" : "pending";
}

export async function saveSettlementLedger(db, commissions) {
  const rows = commissions.filter(row => row.order_id && row.staff_id);
  const now = Date.now();
  for (const part of groups(rows)) {
    await db.batch(part.map(row => db.prepare(`INSERT INTO commission_ledger(
      commission_id,order_id,staff_id,staff_name,order_kind,order_date,currency,rule_version,
      base_amount,commission_amount,signing_fee,signing_currency,payment_status,paid_at,payable_month,
      settlement_status,created_at,updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(commission_id) DO UPDATE SET
      staff_name=excluded.staff_name,order_kind=excluded.order_kind,order_date=excluded.order_date,
      currency=excluded.currency,rule_version=excluded.rule_version,base_amount=excluded.base_amount,
      commission_amount=excluded.commission_amount,signing_fee=excluded.signing_fee,
      signing_currency=excluded.signing_currency,payment_status=excluded.payment_status,
      paid_at=excluded.paid_at,payable_month=excluded.payable_month,settlement_status=excluded.settlement_status,
      settlement_amount=CASE WHEN excluded.settlement_status='eligible' THEN commission_ledger.settlement_amount ELSE NULL END,
      settlement_currency=CASE WHEN excluded.settlement_status='eligible' THEN commission_ledger.settlement_currency ELSE NULL END,
      updated_at=excluded.updated_at`).bind(
      commissionId(row.order_id, row.staff_id), row.order_id, row.staff_id, row.staff_name ?? null,
      row.order_kind ?? null, row.order_date ?? null, row.currency ?? null, row.commission_rule?.version_id || null,
      row.net_base_usd ?? null, row.commission_usd ?? null, row.signing_fee_due ?? null, row.signing_fee_currency ?? null,
      row.payment_status ?? null, row.paid_at ?? null, row.paid_month ?? null, settlementStatus(row), now, now,
    )));
  }
}

export async function saveConvertedSettlementLedger(db, period, commissions) {
  const rows = commissions.filter(row => row.order_id && row.staff_id && row.paid_month === period);
  for (const part of groups(rows)) {
    await db.batch(part.map(row => db.prepare(`UPDATE commission_ledger SET
      settlement_amount=?,settlement_currency=?,settlement_status=?,updated_at=?
      WHERE commission_id=?`).bind(
      row.settlement_amount ?? null, row.settlement_currency || null, settlementStatus(row), Date.now(),
      commissionId(row.order_id, row.staff_id),
    )));
  }
}

export async function saveAccrualLedger(db, period, accruals) {
  const rows = accruals.filter(row => row.order_id && row.staff_id);
  const now = Date.now();
  const sourceIds = [...new Set(rows.map(row => row.ci_id))];
  await run(db, `DELETE FROM commission_accrual_entry WHERE period=? AND (
    ?='[]' OR source_id NOT IN (SELECT value FROM json_each(?)))`, period, JSON.stringify(sourceIds), JSON.stringify(sourceIds));
  for (const part of groups(rows)) {
    const commands = [];
    for (const row of part) {
      const id = commissionId(row.order_id, row.staff_id);
      commands.push(db.prepare(`INSERT INTO commission_ledger(
        commission_id,order_id,staff_id,staff_name,order_kind,order_date,currency,rule_version,
        base_amount,commission_amount,signing_fee,signing_currency,accrual_status,created_at,updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(commission_id) DO UPDATE SET
        staff_name=excluded.staff_name,order_kind=excluded.order_kind,order_date=excluded.order_date,
        currency=COALESCE(commission_ledger.currency,excluded.currency),
        rule_version=COALESCE(excluded.rule_version,commission_ledger.rule_version),
        base_amount=COALESCE(commission_ledger.base_amount,excluded.base_amount),
        commission_amount=COALESCE(commission_ledger.commission_amount,excluded.commission_amount),
        signing_fee=COALESCE(commission_ledger.signing_fee,excluded.signing_fee),
        signing_currency=COALESCE(commission_ledger.signing_currency,excluded.signing_currency),
        accrual_status=excluded.accrual_status,updated_at=excluded.updated_at`).bind(
        id, row.order_id, row.staff_id, row.staff_name ?? null, row.order_kind ?? null, row.order_date ?? null, row.currency ?? null,
        row.commission_rule?.version_id || null, row.base ?? null, row.commission ?? null, row.signing_fee ?? null,
        row.signing_currency ?? null, row.issues.length ? "review" : "accrued", now, now,
      ));
      commands.push(db.prepare(`INSERT INTO commission_accrual_entry(
        commission_id,source_id,period,amount,currency,signing_fee,signing_currency,issues,data,updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(commission_id,source_id) DO UPDATE SET
        period=excluded.period,amount=excluded.amount,currency=excluded.currency,
        signing_fee=excluded.signing_fee,signing_currency=excluded.signing_currency,
        issues=excluded.issues,data=excluded.data,updated_at=excluded.updated_at`).bind(
        id, row.ci_id, period, row.commission ?? null, row.currency ?? null, row.signing_fee ?? null,
        row.signing_currency ?? null, JSON.stringify(row.issues), JSON.stringify(row), now,
      ));
    }
    await db.batch(commands);
  }
  await run(db, `UPDATE commission_ledger SET accrual_status=CASE
    WHEN NOT EXISTS(SELECT 1 FROM commission_accrual_entry e WHERE e.commission_id=commission_ledger.commission_id) THEN 'pending'
    WHEN EXISTS(SELECT 1 FROM commission_accrual_entry e WHERE e.commission_id=commission_ledger.commission_id AND e.issues<>'[]') THEN 'review'
    ELSE 'accrued' END`);
}

export async function getCommissionLedger(db, id) {
  const row = await one(db, `SELECT l.*,(SELECT p.order_name FROM preview_order p WHERE p.order_id=l.order_id
    ORDER BY p.period DESC LIMIT 1) AS order_name FROM commission_ledger l WHERE l.commission_id=?
    AND EXISTS(SELECT 1 FROM rule r WHERE r.kind='staff' AND json_extract(r.data,'$.staff_id')=l.staff_id
      AND json_extract(r.data,'$.staff_id') NOT LIKE 'manual:%')`, id);
  if (!row) return null;
  const [entries, batches] = await Promise.all([
    all(db, "SELECT * FROM commission_accrual_entry WHERE commission_id=? ORDER BY period DESC,source_id", id),
    all(db, `SELECT b.batch_id,b.period,b.status,b.currency,b.data FROM batch b
      JOIN job_item j ON j.job_id=b.job_id AND j.staff_id=b.staff_id
      WHERE j.order_id=? AND b.staff_id=? AND j.eligible=1 ORDER BY b.period DESC`, row.order_id, row.staff_id),
  ]);
  return {
    ...row,
    accrual_entries: entries.map(entry => ({...entry, issues: parse(entry.issues), detail: parse(entry.data)})),
    batches: batches.map(batch => ({...batch, data: parse(batch.data)})),
  };
}
