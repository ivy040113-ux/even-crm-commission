import { AppError, chunks, monthCheck, number } from "./crm.js";
import { readJson, round } from "./rules.js";

const columns = ["entry_id","entry_kind","period","occurred_at","source_id","commission_id","order_id","order_name","ci_id","ci_no",
  "staff_id","staff_name","order_kind","order_date","currency","base_amount","rate","commission_amount","signing_fee","signing_currency",
  "rule_version","issues","data","updated_at"];

function sqlRow(row) {
  return {
    ...row, order_name: row.order_name || null, ci_id: row.ci_id || null, ci_no: row.ci_no || null,
    staff_name: row.staff_name || null, order_kind: row.order_kind || null, order_date: row.order_date || null,
    currency: row.currency || null, base_amount: row.base_amount ?? null, rate: row.rate ?? null,
    commission_amount: row.commission_amount ?? null, signing_fee: row.signing_fee ?? 0, signing_currency: row.signing_currency || null,
    rule_version: row.rule_version || null, issues: JSON.stringify(row.issues || []), data: JSON.stringify(row.data || {}), updated_at: Date.now(),
  };
}

async function upsertEntries(db, rows) {
  for (const group of chunks(rows.map(sqlRow), 100)) {
    await db.prepare(`INSERT INTO invoice_commission_entry(${columns.join(",")})
      SELECT ${columns.map(column => `json_extract(value,'$.${column}')`).join(",")} FROM json_each(?) WHERE true
      ON CONFLICT(entry_id) DO UPDATE SET ${columns.filter(column => column !== "entry_id").map(column => `${column}=excluded.${column}`).join(",")}`)
      .bind(JSON.stringify(group)).run();
  }
}

export async function saveCIEntries(db, period, rows) {
  if (period) {
    monthCheck(period);
    await db.prepare("DELETE FROM invoice_commission_entry WHERE period=? AND entry_kind='ci'").bind(period).run();
  }
  await upsertEntries(db, rows);
}

export async function saveRefundEntries(db, period, rows) {
  monthCheck(period);
  await db.prepare("DELETE FROM invoice_commission_entry WHERE period=? AND entry_kind IN ('refund','signing_reversal')").bind(period).run();
  await upsertEntries(db, rows);
}

export function parseEntry(row) {
  return {...row, issues: readJson(row.issues || "[]"), data: readJson(row.data || "{}")};
}

export async function listEntries(db, {period, staff_id = "", kind = "", page = 1, size = 20} = {}) {
  monthCheck(period);
  const conditions = ["period=?"], args = [period];
  if (staff_id) { conditions.push("staff_id=?"); args.push(staff_id); }
  if (kind === "ci") conditions.push("entry_kind='ci'");
  if (kind === "refund") conditions.push("entry_kind IN ('refund','signing_reversal')");
  const where = conditions.join(" AND ");
  const total = Number((await db.prepare(`SELECT COUNT(*) count FROM invoice_commission_entry WHERE ${where}`).bind(...args).first())?.count || 0);
  const pages = Math.ceil(total / size), current = pages ? Math.min(Math.max(1, Number(page) || 1), pages) : 1;
  const rows = (await db.prepare(`SELECT * FROM invoice_commission_entry WHERE ${where}
    ORDER BY occurred_at DESC,entry_id DESC LIMIT ? OFFSET ?`).bind(...args, size, (current - 1) * size).all()).results;
  return {items: rows.map(parseEntry), total, page: current, pages, size};
}

export async function periodSummary(db, period) {
  monthCheck(period);
  const rows = (await db.prepare(`SELECT currency,
    COUNT(DISTINCT CASE WHEN entry_kind='ci' AND issues='[]' AND commission_amount IS NOT NULL THEN ci_id END) ci_count,
    SUM(CASE WHEN entry_kind='ci' AND commission_amount IS NOT NULL THEN commission_amount ELSE 0 END) shipment_amount,
    SUM(CASE WHEN entry_kind='refund' AND commission_amount IS NOT NULL THEN commission_amount ELSE 0 END) refund_amount,
    SUM(CASE WHEN issues<>'[]' THEN 1 ELSE 0 END) issue_count
    FROM invoice_commission_entry WHERE period=? GROUP BY currency ORDER BY currency`).bind(period).all()).results;
  const signingRows = (await db.prepare(`SELECT signing_currency currency,
    SUM(CASE WHEN entry_kind='ci' AND signing_fee IS NOT NULL THEN signing_fee ELSE 0 END) accrued,
    SUM(CASE WHEN entry_kind='signing_reversal' AND signing_fee IS NOT NULL THEN signing_fee ELSE 0 END) reversed
    FROM invoice_commission_entry WHERE period=? AND signing_fee<>0 GROUP BY signing_currency ORDER BY signing_currency`).bind(period).all()).results;
  const totals = rows.map(row => ({...row, net_amount: round((row.shipment_amount || 0) + (row.refund_amount || 0))}));
  const signing = signingRows.map(row => ({...row, net: round((row.accrued || 0) + (row.reversed || 0))}));
  return {
    totals, signing, issue_count: totals.reduce((sum, row) => sum + Number(row.issue_count || 0), 0),
    ci_count: totals.reduce((sum, row) => sum + Number(row.ci_count || 0), 0),
  };
}

export async function overview(db, period) {
  const [summary, staffRows] = await Promise.all([
    periodSummary(db, period),
    db.prepare(`SELECT staff_id,staff_name,currency,
      COUNT(DISTINCT CASE WHEN entry_kind='ci' AND issues='[]' AND commission_amount IS NOT NULL THEN ci_id END) ci_count,
      SUM(CASE WHEN entry_kind='ci' AND commission_amount IS NOT NULL THEN commission_amount ELSE 0 END) shipment_amount,
      SUM(CASE WHEN entry_kind='refund' AND commission_amount IS NOT NULL THEN commission_amount ELSE 0 END) refund_amount,
      SUM(CASE WHEN issues<>'[]' THEN 1 ELSE 0 END) issue_count
      FROM invoice_commission_entry WHERE period=? GROUP BY staff_id,staff_name,currency ORDER BY staff_name,currency`).bind(period).all(),
  ]);
  return {period, ...summary, staff: staffRows.results.map(row => ({...row, net_amount: round((row.shipment_amount || 0) + (row.refund_amount || 0))}))};
}

export async function listExceptions(db, {period, type = "", q = "", page = 1, size = 30} = {}) {
  monthCheck(period);
  const conditions = ["period=?", "issues<>'[]'"], args = [period];
  if (type === "ci") conditions.push("entry_kind='ci'");
  if (type === "refund") conditions.push("entry_kind IN ('refund','signing_reversal')");
  if (q) {
    conditions.push("(order_name LIKE ? OR ci_no LIKE ? OR source_id LIKE ? OR order_id LIKE ? OR json_extract(data,'$.cn_no') LIKE ?)");
    const search = `%${q}%`; args.push(search, search, search, search, search);
  }
  const where = conditions.join(" AND ");
  const total = Number((await db.prepare(`SELECT COUNT(*) count FROM invoice_commission_entry WHERE ${where}`).bind(...args).first())?.count || 0);
  const pages = Math.ceil(total / size), current = pages ? Math.min(Math.max(1, Number(page) || 1), pages) : 1;
  const rows = (await db.prepare(`SELECT * FROM invoice_commission_entry WHERE ${where}
    ORDER BY occurred_at DESC,entry_id DESC LIMIT ? OFFSET ?`).bind(...args, size, (current - 1) * size).all()).results;
  return {items: rows.map(parseEntry), total, page: current, pages, size};
}

export async function commissionDetail(db, commissionId) {
  const rows = (await db.prepare("SELECT * FROM invoice_commission_entry WHERE commission_id=? ORDER BY period,occurred_at,entry_id")
    .bind(commissionId).all()).results.map(parseEntry);
  if (!rows.length) throw new AppError("未找到计提台账", 404);
  const firstCI = rows.find(row => row.entry_kind === "ci") || rows[0];
  return {
    commission_id: commissionId, order_id: firstCI.order_id, order_name: firstCI.order_name, staff_id: firstCI.staff_id,
    staff_name: firstCI.staff_name, order_kind: firstCI.order_kind, order_date: firstCI.order_date, entries: rows,
  };
}

export async function entriesForPeriod(db, period) {
  monthCheck(period);
  return (await db.prepare("SELECT * FROM invoice_commission_entry WHERE period=? ORDER BY occurred_at,entry_id").bind(period).all()).results.map(parseEntry);
}

export async function ciEntriesForOrders(db, orderIds) {
  if (!orderIds.length) return [];
  return (await db.prepare(`SELECT * FROM invoice_commission_entry WHERE entry_kind='ci'
    AND order_id IN (SELECT value FROM json_each(?)) ORDER BY occurred_at,entry_id`).bind(JSON.stringify([...new Set(orderIds)])).all()).results.map(parseEntry);
}
