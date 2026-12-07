import { AppError, monthCheck, relativeMonth } from "./crm.js";
import { all, one, readJson, round, statement } from "./rules.js";
import { firstSettlementPolicy, settlementSQL } from "./settlement-currency.js";

const columns = ["entry_id","entry_kind","period","occurred_at","source_id","commission_id","order_id","order_name","ci_id","ci_no",
  "staff_id","staff_name","order_kind","order_date","currency","base_amount","rate","commission_amount","signing_fee","signing_currency",
  "rule_version","issues","data","updated_at"];
const table = "invoice_commission_entry";
const settledMonth = `r.refreshed_at IS NOT NULL AND r.completed_policy_version>=${firstSettlementPolicy}`;
const supportedCurrencies = `COALESCE(currency IN (${settlementSQL}),1) AND COALESCE(signing_currency IN (${settlementSQL}),1)`;
// Affected months include refunds linked to a first order shipped in another month.
export const oldStarterKitData = `EXISTS (
  SELECT 1 FROM ${table} AS entry WHERE entry.period=invoice_refresh.period
    AND (entry.order_kind='first' OR (entry.entry_kind='refund' AND EXISTS (
      SELECT 1 FROM ${table} AS ci WHERE ci.order_id=entry.order_id AND ci.entry_kind='ci' AND ci.order_kind='first'
    )))
    AND json_extract(entry.data,'$.kit_policy') IS NOT ?
)`;
const visible = `(SELECT * FROM (
  SELECT ${columns.map(column => `i.${column}`).join(",")},0 provisional
  FROM ${table} i JOIN invoice_refresh r ON r.period=i.period WHERE ${settledMonth}
  UNION ALL
  SELECT ${columns.map(column => column === "period" ? "p.period" : `json_extract(j.value,'$.${column}') AS ${column}`).join(",")},1 provisional
  FROM invoice_refresh_page p JOIN invoice_refresh r USING(period,run_id), json_each(p.data) j
  WHERE NOT (${settledMonth}) AND r.run_policy_version>=${firstSettlementPolicy}
) WHERE ${supportedCurrencies})`;
const rowValues = columns.map(column => `json_extract(value,'$.${column}')`).join(",");

export function serializeEntries(rows) {
  return JSON.stringify(rows.map(row => ({
    ...row, issues: JSON.stringify(row.issues || []), data: JSON.stringify(row.data || {}), updated_at: Date.now(),
  })));
}

export async function completeInvoiceMonth(db, period, runId, lease, refunds) {
  const held = "EXISTS (SELECT 1 FROM invoice_refresh WHERE period=? AND run_id=? AND lease_until=?)";
  const guard = [period, runId, lease];
  // Correcting an invoice date can move the same entry between saved months.
  await db.batch([
    statement(db, `DELETE FROM ${table} WHERE period=? AND ${held}`, period, ...guard),
    statement(db, `INSERT OR REPLACE INTO ${table}(${columns.join(",")}) SELECT ${rowValues}
      FROM invoice_refresh_page p, json_each(p.data) WHERE p.period=? AND p.run_id=? AND ${held}`, period, runId, ...guard),
    statement(db, `INSERT OR REPLACE INTO ${table}(${columns.join(",")}) SELECT ${rowValues} FROM json_each(?) WHERE ${held}`,
      serializeEntries(refunds), ...guard),
    statement(db, `DELETE FROM invoice_refresh_page WHERE period=? AND ${held}`, period, ...guard),
    statement(db, `UPDATE invoice_refresh SET refreshed_at=?,completed_revision=run_revision,completed_fx_revision=run_fx_revision,
      completed_policy_version=run_policy_version,run_id=NULL,offset=0,lease_until=0
      WHERE period=? AND run_id=? AND lease_until=?`, Date.now(), ...guard),
  ]);
}

export function parseEntry(row) {
  return {...row, issues: readJson(row.issues || "[]"), data: readJson(row.data || "{}")};
}

async function selectEntries(db, conditions, args, page, size) {
  const where = conditions.join(" AND ");
  const total = Number((await one(db, `SELECT COUNT(*) count FROM ${visible} WHERE ${where}`, ...args))?.count || 0);
  const pages = Math.ceil(total / size), current = pages ? Math.min(Math.max(1, Number(page) || 1), pages) : 1;
  const rows = await all(db, `SELECT * FROM ${visible} WHERE ${where}
    ORDER BY occurred_at DESC,entry_id DESC LIMIT ? OFFSET ?`, ...args, size, (current - 1) * size);
  return {items: rows.map(parseEntry), total, page: current, pages, size};
}

function addSearch(conditions, args, query) {
  if (!query) return;
  conditions.push("(instr(lower(order_name),lower(?))>0 OR instr(lower(ci_no),lower(?))>0 OR instr(lower(order_id),lower(?))>0 OR instr(lower(json_extract(data,'$.cn_no')),lower(?))>0)");
  const search = query.slice(0, 100);
  args.push(search, search, search, search);
}

export async function listEntries(db, {period, staff_id = "", kind = "", status = "", q = "", page = 1, size = 20} = {}) {
  monthCheck(period);
  const conditions = ["period=?"], args = [period];
  if (staff_id) { conditions.push("staff_id=?"); args.push(staff_id); }
  if (kind === "ci") conditions.push("entry_kind='ci'");
  if (kind === "refund") conditions.push("entry_kind IN ('refund','signing_reversal')");
  if (status === "review") conditions.push("issues<>'[]'");
  if (status === "accrued") conditions.push("issues='[]'");
  addSearch(conditions, args, q);
  return selectEntries(db, conditions, args, page, size);
}

export async function listCreditNotes(db, {period, q = "", page = 1, size = 20}) {
  monthCheck(period);
  const scope = `WITH refunds AS (
    SELECT *, COALESCE('id:' || NULLIF(json_extract(data,'$.credit_note_id'),''),
      'no:' || NULLIF(json_extract(data,'$.cn_no'),''), 'entry:' || entry_id) note_key
    FROM ${visible} WHERE period=? AND provisional=0 AND entry_kind IN ('refund','signing_reversal')
  ), notes AS (
    SELECT note_key, MAX(occurred_at) occurred_at FROM refunds GROUP BY note_key
    HAVING MAX(instr(lower(COALESCE(json_extract(data,'$.cn_no'),'')), lower(?))) > 0
  )`;
  const filters = [period, q.slice(0, 128)];
  const total = Number((await one(db, `${scope} SELECT COUNT(*) count FROM notes`, ...filters))?.count || 0);
  const pages = Math.ceil(total / size), current = pages ? Math.min(Math.max(1, page), pages) : 1;
  const rows = await all(db, `${scope}, selected AS (
    SELECT * FROM notes ORDER BY occurred_at DESC,note_key LIMIT ? OFFSET ?
  )
  SELECT r.*, ci.period original_accrual_period
  FROM selected s JOIN refunds r USING(note_key)
  LEFT JOIN ${table} ci ON ci.entry_id=json_extract(r.data,'$.original_ci_entry_id') AND ci.entry_kind='ci'
  ORDER BY s.occurred_at DESC,s.note_key,r.entry_kind,r.entry_id`, ...filters, size, (current - 1) * size);
  const notes = new Map();
  for (const row of rows) {
    const item = parseEntry(row);
    if (!notes.has(row.note_key)) notes.set(row.note_key, {
      key: row.note_key, credit_note_no: item.data.cn_no || null, credit_note_status: item.data.credit_note_status || null,
      occurred_at: item.occurred_at, period: item.period, lines: [],
    });
    const signing = item.entry_kind === "signing_reversal";
    const amount = signing ? item.signing_fee : item.commission_amount;
    const matched = Boolean(item.data.original_ci_entry_id);
    const settled = matched && amount != null && !item.issues.length;
    notes.get(row.note_key).lines.push({
      entry_kind: item.entry_kind, order: item.order_name || item.order_id, store: item.data.store_name,
      staff: item.staff_name, sku: item.data.refund_sku, description: item.data.refund_description,
      quantity: signing ? null : item.data.refund_qty, refund_amount: signing ? null : item.data.refund_amount,
      refund_currency: item.data.fx?.original_currency || item.currency, invoice_no: item.ci_no,
      original_accrual_period: row.original_accrual_period, commission_id: matched ? item.commission_id : null,
      match_method: item.data.match_method, matched, settled, amount: settled ? amount : null,
      currency: signing ? item.signing_currency : item.currency, fx_issue: item.data.fx?.issue, issues: item.issues,
    });
  }
  return {items: [...notes.values()], total, page: current, pages};
}

export async function listExceptions(db, {period, type = "", q = "", page = 1, size = 30} = {}) {
  monthCheck(period);
  const conditions = ["period=?", "issues<>'[]'"], args = [period];
  if (type === "shipment") conditions.push("(entry_kind<>'ci' OR EXISTS (SELECT 1 FROM json_each(issues) WHERE value GLOB 'CI*' AND value NOT GLOB 'CI 门店*'))");
  if (type === "order") conditions.push("EXISTS (SELECT 1 FROM json_each(issues) WHERE value GLOB '*订单*' OR value GLOB '*SKU*' OR value GLOB '*首包*')");
  if (type === "staff") conditions.push("EXISTS (SELECT 1 FROM json_each(issues) WHERE value GLOB '*销售*' OR value GLOB '*费率*' OR value GLOB 'CI 门店*')");
  addSearch(conditions, args, q);
  return selectEntries(db, conditions, args, page, size);
}

export async function overview(db, period) {
  monthCheck(period);
  const [rows, counts] = await Promise.all([
    all(db, `WITH grouped AS (
      SELECT staff_id,staff_name,currency,
        CASE WHEN entry_kind='ci' THEN ci_id END ci,
        CASE WHEN entry_kind='ci' AND order_id<>'' THEN order_id END order_no,
        CASE WHEN entry_kind='ci' AND issues='[]' THEN base_amount ELSE 0 END base,
        CASE WHEN entry_kind='ci' AND issues='[]' THEN commission_amount ELSE 0 END shipment,
        CASE WHEN entry_kind='refund' AND issues='[]' THEN commission_amount ELSE 0 END refund,
        0 signing, CASE WHEN issues<>'[]' THEN 1 ELSE 0 END review
      FROM ${visible} WHERE period=? AND staff_id<>'unassigned' AND entry_kind<>'signing_reversal'
      UNION ALL
      SELECT staff_id,staff_name,signing_currency,NULL,NULL,0,0,0,signing_fee,0
      FROM ${visible} WHERE period=? AND staff_id<>'unassigned' AND signing_fee<>0)
      SELECT staff_id,MAX(staff_name) staff_name,currency,COUNT(DISTINCT ci) ci_count,COUNT(DISTINCT order_no) order_count,
        SUM(base) base_amount,SUM(shipment) shipment_amount,SUM(refund) refund_amount,SUM(signing) signing_fee,SUM(review) issue_count
      FROM grouped GROUP BY staff_id,currency ORDER BY staff_name,currency`, period, period),
    one(db, `SELECT COUNT(DISTINCT CASE WHEN entry_kind='ci' AND issues='[]' THEN ci_id END) ci_count,
      COUNT(CASE WHEN issues<>'[]' THEN 1 END) issue_count,
      COUNT(json_extract(data,'$.fx.issue')) fx_pending FROM ${visible} WHERE period=?`, period),
  ]);
  const staff = rows.map(row => ({...row, net_amount: round((row.shipment_amount || 0) + (row.refund_amount || 0) + (row.signing_fee || 0))}));
  const totalsByCurrency = new Map();
  for (const row of staff) {
    if (!row.currency) continue;
    const entry = totalsByCurrency.get(row.currency) || {currency: row.currency, shipment_amount: 0, refund_amount: 0, signing_fee: 0, net_amount: 0};
    for (const field of ["shipment_amount", "refund_amount", "signing_fee", "net_amount"]) entry[field] = round(entry[field] + (row[field] || 0));
    totalsByCurrency.set(row.currency, entry);
  }
  return {period, ci_count: counts.ci_count, issue_count: counts.issue_count, fx_pending: counts.fx_pending, staff, totals: [...totalsByCurrency.values()]};
}

export async function monthlyTrend(db, period) {
  monthCheck(period);
  const start = relativeMonth(period, -11);
  const [ready, rows] = await Promise.all([
    all(db, `SELECT period FROM invoice_refresh r WHERE period BETWEEN ? AND ? AND ${settledMonth}`, start, period),
    all(db, `SELECT i.period,i.currency,SUM(i.commission_amount) total FROM ${table} i JOIN invoice_refresh r ON i.period=r.period
      WHERE i.period BETWEEN ? AND ? AND ${settledMonth} AND ${supportedCurrencies} AND i.issues='[]' AND i.entry_kind='ci'
      AND i.currency IS NOT NULL GROUP BY i.period,i.currency`, start, period),
  ]);
  const complete = new Set(ready.map(row => row.period));
  return Array.from({length: 12}, (_, index) => {
    const month = relativeMonth(start, index);
    return {period: month, ready: complete.has(month), totals: complete.has(month) ? rows.filter(row => row.period === month) : []};
  });
}

export async function commissionDetail(db, commissionId) {
  const rows = (await all(db, `SELECT * FROM ${visible} WHERE commission_id=? AND provisional=0 ORDER BY period,occurred_at,entry_id`, commissionId)).map(parseEntry);
  if (!rows.length) throw new AppError("未找到计提台账", 404);
  const first = rows.find(row => row.entry_kind === "ci") || rows[0];
  return {
    commission_id: commissionId, order_id: first.order_id, order_name: first.order_name, staff_id: first.staff_id,
    staff_name: first.staff_name, order_kind: first.order_kind, order_date: first.order_date, entries: rows,
  };
}

export async function entriesForPeriod(db, period) {
  monthCheck(period);
  return (await all(db, `SELECT * FROM ${visible} WHERE period=? AND provisional=0 ORDER BY occurred_at,entry_id`, period)).map(parseEntry);
}

export async function ciEntriesForOrders(db, orderIds, {savedOnly = false} = {}) {
  if (!orderIds.length) return [];
  const source = savedOnly ? visible : table;
  return (await all(db, `SELECT * FROM ${source} WHERE entry_kind='ci' ${savedOnly ? "AND provisional=0" : ""}
    AND order_id IN (SELECT value FROM json_each(?)) ORDER BY occurred_at,entry_id`, JSON.stringify([...new Set(orderIds)]))).map(parseEntry);
}
