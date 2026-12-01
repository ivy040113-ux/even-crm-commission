import { currentMonth, monthCheck, relativeMonth } from "./crm.js";
import { syncAccruals } from "./accruals.js";
import { syncRefunds } from "./refunds.js";

let queue = Promise.resolve();

export function refreshPeriod(crm, db, period) {
  monthCheck(period);
  const task = queue.then(async () => {
    const ciRows = await syncAccruals(crm, db, {period, replacePeriod: true});
    const refundRows = await syncRefunds(crm, db, period);
    return {period, ci_count: new Set(ciRows.map(row => row.ci_id).filter(Boolean)).size,
      refund_count: refundRows.filter(row => row.entry_kind === "refund").length,
      signing_reversal_count: refundRows.filter(row => row.entry_kind === "signing_reversal").length,
      entry_count: ciRows.length + refundRows.length, refreshed_at: Date.now()};
  });
  queue = task.catch(() => {});
  return task;
}

export async function historyPeriods(crm) {
  const options = {select: ["_createdAt"], size: 1, order_by: [{field: "_createdAt", direction: "asc"}]};
  const [ci, creditNotes] = await Promise.all([crm.query("commercial_invoice", options), crm.query("credit_note", options)]);
  const timestamps = [...ci.items, ...creditNotes.items].map(row => Number(row._createdAt)).filter(value => Number.isFinite(value) && value > 0);
  const current = currentMonth();
  if (!timestamps.length) return {start: current, end: current, periods: [current]};
  const start = new Date(Math.min(...timestamps) + 8 * 3600000).toISOString().slice(0, 7);
  if (start > current) return {start: current, end: current, periods: [current]};
  const periods = [];
  for (let period = start; period <= current; period = relativeMonth(period, 1)) periods.push(period);
  return {start, end: current, periods};
}
