import { currentMonth, monthCheck, relativeMonth } from "./crm.js";
import { calculateAccruals, invoicePage } from "./accruals.js";
import { calculateRefunds } from "./refunds.js";
import { captureMonthEndQuotes, fxRevisionSQL, monthQuotes, settleEntries } from "./fx.js";
import { completeInvoiceMonth, oldStarterKitData, serializeEntries } from "./ledger.js";
import { all, one, run, statement } from "./rules.js";
import { KIT_POLICY } from "./starter-kit.js";
import { firstSettlementPolicy } from "./settlement-currency.js";

const pageSize = 100;
const leaseMs = 120_000;
const scheduledAge = 55 * 60_000;
const lateShipmentAge = 24 * 60 * 60_000;
const policyVersion = 6;
export const defaultPeriod = () => relativeMonth(currentMonth(), -1);

export async function refreshInfo(db, period) {
  monthCheck(period);
  const row = await one(db, `SELECT refreshed_at,run_id,offset,completed_revision,completed_policy_version,run_policy_version,lease_until,completed_fx_revision,
    ${fxRevisionSQL} fx_revision,
    (SELECT COALESCE(MAX(id),0) FROM audit) revision,
    ${oldStarterKitData} AS kit_stale FROM invoice_refresh WHERE period=?`, currentMonth(), KIT_POLICY, period);
  const hasSavedRows = !!row?.refreshed_at;
  const ready = hasSavedRows && row.completed_policy_version >= firstSettlementPolicy;
  const settlement_stale = hasSavedRows && (!ready || row.completed_fx_revision !== row.fx_revision);
  const invoice_scope_stale = hasSavedRows && row.completed_policy_version < policyVersion;
  const stale = !ready || !!row.run_id || !!row.kit_stale || row.completed_revision !== row.revision
    || settlement_stale || invoice_scope_stale;
  const phase = row?.run_id ? (row.offset < 0 ? "refunds" : "invoices") : null;
  const preview = !ready && row?.run_policy_version >= firstSettlementPolicy && (phase === "refunds" || (row?.offset || 0) > 0);
  return {period, ready, stale, settlement_stale, invoice_scope_stale, phase, preview,
    busy: Number(row?.lease_until || 0) > Date.now(), refreshed_at: ready ? row.refreshed_at : null, scanned: Math.max(0, row?.offset || 0)};
}

export async function refreshPeriod(crm, db, period, force = false) {
  const info = await refreshInfo(db, period);
  if (!info.stale && !force) return info;
  await run(db, "INSERT OR IGNORE INTO invoice_refresh(period) VALUES(?)", period);
  const now = Date.now(), lease = now + leaseMs, runId = crypto.randomUUID();
  const closed = period < currentMonth();
  const quotes = await monthQuotes(db, period), fxRevision = closed ? 1 + quotes.revision : 0;
  const state = await one(db, `UPDATE invoice_refresh SET
      run_id=CASE WHEN run_id IS NULL OR run_revision<>revision OR run_policy_version<>? OR run_fx_revision<>? THEN ? ELSE run_id END,
      offset=CASE WHEN run_id IS NULL OR run_revision<>revision OR run_policy_version<>? OR run_fx_revision<>? THEN 0 ELSE offset END,
      run_revision=revision,run_policy_version=?,run_fx_revision=?,lease_until=?
    FROM (SELECT COALESCE(MAX(id),0) revision FROM audit)
    WHERE period=? AND lease_until<=?
      AND (run_id IS NOT NULL OR refreshed_at IS NULL OR completed_revision<>revision
        OR completed_policy_version<>? OR completed_fx_revision<>? OR ?=1 OR ${oldStarterKitData})
    RETURNING run_id,offset`, policyVersion, fxRevision, runId, policyVersion, fxRevision, policyVersion, fxRevision, lease,
    period, now, policyVersion, fxRevision, Number(force), KIT_POLICY);
  if (!state) return refreshInfo(db, period);

  try {
    let rows, next;
    if (state.offset < 0) {
      const refunds = await calculateRefunds(crm, db, period, -1 - state.offset);
      if (refunds.next === null) {
        await completeInvoiceMonth(db, period, state.run_id, lease, settleEntries(refunds.rows, quotes, closed));
        return refreshInfo(db, period);
      }
      rows = refunds.rows;
      next = -1 - refunds.next;
    } else {
      const {items} = await invoicePage(crm, period, state.offset, pageSize);
      rows = await calculateAccruals(crm, db, items);
      next = items.length < pageSize ? -1 : state.offset + items.length;
    }
    await db.batch([
      statement(db, `DELETE FROM invoice_refresh_page WHERE period=? AND run_id<>?
        AND EXISTS (SELECT 1 FROM invoice_refresh WHERE period=? AND run_id=? AND lease_until=?)`, period, state.run_id, period, state.run_id, lease),
      statement(db, `INSERT OR REPLACE INTO invoice_refresh_page(period,run_id,offset,data)
        SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM invoice_refresh WHERE period=? AND run_id=? AND lease_until=?)`,
        period, state.run_id, state.offset, serializeEntries(settleEntries(rows, quotes, closed)), period, state.run_id, lease),
      statement(db, "UPDATE invoice_refresh SET offset=?,lease_until=0 WHERE period=? AND run_id=? AND lease_until=?",
        next, period, state.run_id, lease),
    ]);
  } catch (error) {
    await run(db, "UPDATE invoice_refresh SET lease_until=0 WHERE period=? AND run_id=? AND lease_until=?", period, state.run_id, lease);
    throw error;
  }
  return refreshInfo(db, period);
}


export async function requestMonth(db, period) {
  if (period <= currentMonth()) await run(db, "INSERT OR IGNORE INTO invoice_refresh(period) VALUES(?)", period);
}

export async function advanceFinanceSync(crm, db) {
  await captureMonthEndQuotes(db);
  const current = currentMonth(), previous = defaultPeriod(), first = relativeMonth(previous, -11);
  await run(db, `INSERT OR IGNORE INTO invoice_refresh(period)
    SELECT value FROM json_each(?)`, JSON.stringify([current, ...Array.from({length: 12}, (_, index) => relativeMonth(previous, -index))]));
  const now = Date.now();
  const due = await all(db, `SELECT period,lease_until,run_id,refreshed_at
    FROM invoice_refresh
    WHERE period<=? AND (
      run_id IS NOT NULL OR refreshed_at IS NULL OR
      (period IN (?,?) AND refreshed_at<=?) OR
      completed_policy_version<>? OR
      completed_fx_revision<>${fxRevisionSQL} OR
      (period>=? AND (
        completed_revision IS NOT (SELECT COALESCE(MAX(id),0) FROM audit)
        OR ${oldStarterKitData}
        OR (refreshed_at<=? AND EXISTS (
          SELECT 1 FROM invoice_commission_entry i WHERE i.period=invoice_refresh.period
          AND i.entry_kind='ci' AND i.issues LIKE '%尚未发货或发货记录不完整%'
        ))
      ))
    )
    ORDER BY CASE period WHEN ? THEN 0 WHEN ? THEN 1 ELSE 2 END, period DESC`,
    current, previous, current, now - scheduledAge, policyVersion, current, first, KIT_POLICY, now - lateShipmentAge, previous, current);
  if (!due.length) return {done: true};
  const next = due.find(row => row.lease_until <= now);
  if (!next) return {done: false, retry_after_ms: Math.max(1000, Math.min(5000, Math.min(...due.map(row => row.lease_until)) - now))};
  try {
    return {done: false, ...await refreshPeriod(crm, db, next.period, !next.run_id && !!next.refreshed_at)};
  } catch (error) {
    await run(db, "UPDATE invoice_refresh SET lease_until=? WHERE period=? AND run_id IS NOT NULL AND lease_until=0", now + 120_000, next.period);
    throw error;
  }
}
