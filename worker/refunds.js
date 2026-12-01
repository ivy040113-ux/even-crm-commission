import { chinaDate, dateMs, monthCheck, monthFilter, number, reference } from "./crm.js";
import { syncAccruals } from "./accruals.js";
import { ciEntriesForOrders, saveRefundEntries } from "./ledger.js";
import { round, rules } from "./rules.js";

const validNoteStatuses = new Set(["active", "used", "option_active"]);
const byId = rows => new Map(rows.map(row => [reference(row._id), row]));
const skuKey = value => String(value || "").trim().toUpperCase();
const special = value => ["SHIPPING", "TAX", "ADJUSTMENT"].includes(skuKey(value));
const sameMoney = (a, b) => a !== null && b !== null && Math.abs(a - b) <= .02;

function flattenCILines(entries) {
  return entries.flatMap(entry => (entry.data.lines || []).filter(line => line.included)
    .map(line => ({entry, line})));
}

function matchRefund(detail, entries, aliases) {
  const candidates = flattenCILines(entries);
  if (!candidates.length) return {issue: "未找到原 CI 商品计提，暂不虚构冲减"};
  const refundSku = skuKey(detail.sku), targets = new Set([refundSku, ...(aliases[refundSku] || []).map(skuKey)]);
  const identified = candidates.filter(({line}) => targets.has(skuKey(line.sku)));
  const amount = number(detail.refund_amount);
  const search = pool => {
    if (!pool.length) return null;
    const exact = amount !== null && amount > 0 ? pool.filter(({line}) => sameMoney(amount, line.amount)) : [];
    if (exact.length === 1) return {candidate: exact[0], method: "sku_amount"};
    if (pool.length === 1) return {candidate: pool[0], method: targets.size > 1 || identified.length ? "sku_alias" : "single_line"};
    const description = String(detail.description || "").trim().toLowerCase();
    if (description.length >= 3) {
      const titled = pool.filter(({line}) => {
        const title = String(line.title || "").toLowerCase();
        return title && (title.includes(description) || description.includes(title));
      });
      if (titled.length === 1) return {candidate: titled[0], method: "title"};
      if (exact.length) return {candidate: exact[0], method: "amount"};
    }
    return null;
  };
  const direct = search(identified);
  if (direct) return direct;
  if (!identified.length) {
    const fallback = search(candidates);
    if (fallback) return {...fallback, method: fallback.method === "amount" ? "amount" : "unique_order_line"};
  }
  return {issue: identified.length > 1 || candidates.length > 1
    ? "原 CI／商品行存在多个候选，无法唯一匹配，未自动冲减"
    : "退款 SKU 未匹配原 CI 商品行，请维护 SKU 别名"};
}

function refundRatio(detail, line) {
  const qty = number(detail.qty), amount = number(detail.refund_amount);
  const quantityRatio = qty !== null && qty > 0 && line.qty > 0 ? Math.min(1, qty / line.qty) : null;
  if (amount !== null && amount > 0 && line.amount > 0 && amount < line.amount && (quantityRatio === null || quantityRatio >= 1)) {
    return Math.min(1, amount / line.amount);
  }
  return quantityRatio ?? 1;
}

function validRefund(detail, notes, afterSales) {
  const note = notes.get(reference(detail.lookup_1e244ada11f));
  const orderId = reference(detail.order_no);
  const after = afterSales.filter(row => reference(row.order) === orderId && row.refund_status === "refunded");
  return note && validNoteStatuses.has(note.status) && after.length > 0 ? note : null;
}

function baseRefundRow(detail, note, order, period) {
  const orderId = reference(detail.order_no) || reference(note.order_no?.[0]) || reference(note._id);
  return {
    entry_id: `refund:${reference(detail._id)}`, entry_kind: "refund", period,
    occurred_at: dateMs(note._createdAt), source_id: reference(detail._id), commission_id: `${orderId}:unassigned`,
    order_id: orderId, order_name: order?.name || orderId, ci_id: null, ci_no: null,
    staff_id: "unassigned", staff_name: "未分配", order_kind: null, order_date: dateMs(order?.created_time),
    currency: note.currency_code || null, base_amount: null, rate: null, commission_amount: null,
    signing_fee: 0, signing_currency: null, rule_version: null,
    data: {
      cn_no: note.cn_no, credit_note_id: reference(note._id), credit_note_status: note.status,
      credit_note_created_at: dateMs(note._createdAt), refund_sku: detail.sku, refund_description: detail.description,
      refund_qty: number(detail.qty), refund_amount: number(detail.refund_amount),
    },
  };
}

function applyCandidate(row, candidate, method, detail) {
  if (!candidate) return row;
  const {entry, line} = candidate, ratio = refundRatio(detail, line);
  const amount = number(line.amount), rate = number(entry.rate);
  return {
    ...row, commission_id: entry.commission_id, ci_id: entry.ci_id, ci_no: entry.ci_no,
    staff_id: entry.staff_id, staff_name: entry.staff_name, order_kind: entry.order_kind, order_date: entry.order_date,
    currency: entry.currency, rate, base_amount: amount === null ? null : -round(amount * ratio),
    commission_amount: amount === null || rate === null ? null : -round(amount * ratio * rate),
    rule_version: entry.rule_version,
    data: {...row.data, match_method: method, ratio, original_ci_entry_id: entry.entry_id,
      original_order_line_id: line.order_line_id, original_ci_item_id: line.ci_item_id,
      original_sku: line.sku, original_amount: line.amount, original_qty: line.qty},
  };
}

function fullyRefunded(entries, allocation, unmatched) {
  const lines = flattenCILines(entries);
  if (!lines.length || unmatched) return false;
  return lines.every(({line}) => (allocation.get(line.ci_item_id) || 0) + 1e-8 >= (line.qty || 1));
}

export async function syncRefunds(crm, db, period) {
  monthCheck(period);
  const currentNotes = await crm.all("credit_note", {conditions: monthFilter("_createdAt", period, "credit_note"),
    orderBy: [{field: "_createdAt", direction: "asc"}]});
  if (!currentNotes.length) {
    await saveRefundEntries(db, period, []);
    return [];
  }
  const noteIds = currentNotes.map(note => reference(note._id));
  const currentDetails = await crm.related("refund_details", "lookup_1e244ada11f", noteIds);
  const orderIds = [...new Set([
    ...currentDetails.map(detail => reference(detail.order_no)),
    ...currentNotes.flatMap(note => (note.order_no || []).map(reference)),
  ].filter(Boolean))];
  if (!orderIds.length) {
    await saveRefundEntries(db, period, []);
    return [];
  }
  const [orders, afterSales] = await Promise.all([
    crm.related("order", "_id", orderIds, {lookup: false}),
    crm.related("after_sales_order", "order", orderIds),
  ]);
  await syncAccruals(crm, db, {orderIds});
  const [entries, allDetails, rule] = await Promise.all([
    ciEntriesForOrders(db, orderIds), crm.related("refund_details", "order_no", orderIds), rules(crm, db),
  ]);
  const allNoteIds = [...new Set(allDetails.map(detail => reference(detail.lookup_1e244ada11f)).filter(Boolean))];
  const allNotes = byId(await crm.related("credit_note", "_id", allNoteIds, {lookup: false}));
  const currentById = byId(currentNotes), orderMap = byId(orders), rows = [];

  for (const detail of currentDetails) {
    const note = currentById.get(reference(detail.lookup_1e244ada11f));
    if (!note || !validNoteStatuses.has(note.status)) continue;
    if (!validRefund(detail, currentById, afterSales)) continue;
    const type = skuKey(detail.sku);
    if (type === "SHIPPING" || type === "TAX") continue;
    const orderId = reference(detail.order_no), orderEntries = entries.filter(entry => entry.order_id === orderId);
    let row = baseRefundRow(detail, note, orderMap.get(orderId), period);
    if (type === "ADJUSTMENT") {
      row.issues = ["价格调整退款需人工关联原商品，未自动冲减"];
      rows.push(row);
      continue;
    }
    const matched = matchRefund(detail, orderEntries, rule.refundAliases);
    if (matched.candidate) {
      row = applyCandidate(row, matched.candidate, matched.method, detail);
      row.issues = row.commission_amount === null ? ["原 CI 金额或费率不完整，未自动冲减"] : [];
    } else row.issues = [matched.issue];
    rows.push(row);
  }

  const states = new Map();
  for (const detail of allDetails) {
    const orderId = reference(detail.order_no);
    if (!orderId || special(detail.sku)) {
      if (orderId && skuKey(detail.sku) === "ADJUSTMENT" && validRefund(detail, allNotes, afterSales)) {
        const state = states.get(orderId) || {all: new Map(), before: new Map(), unmatchedAll: false, unmatchedBefore: false};
        state.unmatchedAll = true;
        if (dateMs(allNotes.get(reference(detail.lookup_1e244ada11f))?._createdAt) < dateMs(`${period}-01T00:00:00+08:00`)) state.unmatchedBefore = true;
        states.set(orderId, state);
      }
      continue;
    }
    const note = validRefund(detail, allNotes, afterSales);
    if (!note) continue;
    const state = states.get(orderId) || {all: new Map(), before: new Map(), unmatchedAll: false, unmatchedBefore: false};
    const matched = matchRefund(detail, entries.filter(entry => entry.order_id === orderId), rule.refundAliases);
    const before = dateMs(note._createdAt) < dateMs(`${period}-01T00:00:00+08:00`);
    if (!matched.candidate) {
      state.unmatchedAll = true;
      if (before) state.unmatchedBefore = true;
    } else {
      const {line} = matched.candidate, ratio = refundRatio(detail, line), units = ratio * (line.qty || 1);
      state.all.set(line.ci_item_id, (state.all.get(line.ci_item_id) || 0) + units);
      if (before) state.before.set(line.ci_item_id, (state.before.get(line.ci_item_id) || 0) + units);
    }
    states.set(orderId, state);
  }
  const periodStart = dateMs(`${period}-01T00:00:00+08:00`);
  for (const orderId of orderIds) {
    const orderEntries = entries.filter(entry => entry.order_id === orderId), state = states.get(orderId);
    if (!state || !fullyRefunded(orderEntries, state.all, state.unmatchedAll)) continue;
    if (fullyRefunded(orderEntries, state.before, state.unmatchedBefore)) continue;
    const latestRefund = allDetails.filter(detail => reference(detail.order_no) === orderId)
      .map(detail => dateMs(allNotes.get(reference(detail.lookup_1e244ada11f))?._createdAt)).filter(Boolean).sort((a, b) => b - a)[0];
    if (!latestRefund || latestRefund < periodStart || chinaDate(latestRefund).slice(0, 7) !== period) continue;
    for (const entry of orderEntries.filter(row => row.order_kind === "first" && row.signing_fee > 0)) {
      rows.push({
        ...entry, entry_id: `signing:${orderId}:${entry.staff_id}`, entry_kind: "signing_reversal", period,
        occurred_at: latestRefund, source_id: `signing:${orderId}:${entry.staff_id}`, base_amount: 0,
        commission_amount: 0, signing_fee: -entry.signing_fee, issues: [],
        data: {original_ci_entry_id: entry.entry_id, reason: "首包商品已全部退款，冲回一次性签约费"},
      });
    }
  }

  const detailNoteIds = new Set(currentDetails.map(detail => reference(detail.lookup_1e244ada11f)));
  for (const note of currentNotes.filter(row => !detailNoteIds.has(reference(row._id)) && validNoteStatuses.has(row.status))) {
    const orderId = reference(note.order_no?.[0]);
    if (!orderId || !afterSales.some(row => reference(row.order) === orderId && row.refund_status === "refunded")) continue;
    rows.push({
      entry_id: `refund:${reference(note._id)}:missing`, entry_kind: "refund", period, occurred_at: dateMs(note._createdAt),
      source_id: reference(note._id), commission_id: `${orderId}:unassigned`, order_id: orderId,
      order_name: orderMap.get(orderId)?.name || orderId, ci_id: null, ci_no: null, staff_id: "unassigned", staff_name: "未分配",
      order_kind: null, order_date: dateMs(orderMap.get(orderId)?.created_time), currency: note.currency_code || null,
      base_amount: null, rate: null, commission_amount: null, signing_fee: 0, signing_currency: null,
      rule_version: null, issues: ["Credit Note 缺退款商品明细，未自动冲减"], data: {cn_no: note.cn_no},
    });
  }
  rows.sort((a, b) => (a.occurred_at || 0) - (b.occurred_at || 0) || a.entry_id.localeCompare(b.entry_id));
  await saveRefundEntries(db, period, rows);
  return rows;
}
