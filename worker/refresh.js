import { currentMonth, monthCheck, relativeMonth } from "./crm.js";
import { calculateAccruals, invoicePage } from "./accruals.js";
import { calculateRefunds } from "./refunds.js";
import { completeInvoiceMonth, oldStarterKitData, serializeEntries } from "./ledger.js";
import { one, run, statement } from "./rules.js";
import { KIT_POLICY } from "./starter-kit.js";

const pageSize = 100;
const leaseMs = 120_000;
const maxAge = 10 * 60_000;
export const defaultPeriod = () => relativeMonth(currentMonth(), -1);

export async function refreshInfo(db, period) {
  monthCheck(period);
  const row = await one(db, `SELECT refreshed_at,run_id,offset,completed_revision,
    (SELECT COALESCE(MAX(id),0) FROM audit) revision,
    ${oldStarterKitData} AS kit_stale FROM invoice_refresh WHERE period=?`, KIT_POLICY, period);
  const ready = !!row?.refreshed_at;
  const stale = !ready || !!row.run_id || !!row.kit_stale || row.completed_revision !== row.revision || row.refreshed_at < Date.now() - maxAge;
  const phase = row?.run_id ? (row.offset < 0 ? "refunds" : "invoices") : null;
  const preview = !ready && (phase === "refunds" || (row?.offset || 0) > 0);
  return {period, ready, stale, phase, preview, refreshed_at: row?.refreshed_at || null, scanned: Math.max(0, row?.offset || 0)};
}

export async function refreshPeriod(crm, db, period, force = false) {
  const info = await refreshInfo(db, period);
  if (!info.stale && !force) return info;
  await run(db, "INSERT OR IGNORE INTO invoice_refresh(period) VALUES(?)", period);
  const now = Date.now(), lease = now + leaseMs, runId = crypto.randomUUID();
  const state = await one(db, `UPDATE invoice_refresh SET
      run_id=CASE WHEN run_id IS NULL OR run_revision<>revision THEN ? ELSE run_id END,
      offset=CASE WHEN run_id IS NULL OR run_revision<>revision THEN 0 ELSE offset END,
      run_revision=revision,lease_until=?
    FROM (SELECT COALESCE(MAX(id),0) revision FROM audit)
    WHERE period=? AND lease_until<=?
      AND (run_id IS NOT NULL OR refreshed_at IS NULL OR completed_revision<>revision OR refreshed_at<=? OR ?=1 OR ${oldStarterKitData})
    RETURNING run_id,offset`, runId, lease, period, now, now - maxAge, Number(force), KIT_POLICY);
  if (!state) return refreshInfo(db, period);

  try {
    let rows, next;
    if (state.offset < 0) {
      const refunds = await calculateRefunds(crm, db, period, -1 - state.offset);
      if (refunds.next === null) {
        await completeInvoiceMonth(db, period, state.run_id, lease, refunds.rows);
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
        period, state.run_id, state.offset, serializeEntries(rows), period, state.run_id, lease),
      statement(db, "UPDATE invoice_refresh SET offset=?,lease_until=0 WHERE period=? AND run_id=? AND lease_until=?",
        next, period, state.run_id, lease),
    ]);
  } catch (error) {
    await run(db, "UPDATE invoice_refresh SET lease_until=0 WHERE period=? AND run_id=? AND lease_until=?", period, state.run_id, lease);
    throw error;
  }
  return refreshInfo(db, period);
}
