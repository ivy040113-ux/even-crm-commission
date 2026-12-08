import { AppError } from "./crm.js";
import { all } from "./rules.js";

export function readListFilters(url) {
  const raw = url.searchParams.get("filters");
  if (!raw) return {};
  const filters = JSON.parse(raw);
  if (!filters || typeof filters !== "object" || Array.isArray(filters)) throw new AppError("筛选条件格式有误", 400);
  return filters;
}

export function addListFilters(conditions, args, fields, filters) {
  for (const [field, value] of Object.entries(filters)) {
    if (!Object.hasOwn(fields, field) || typeof value !== "string" || value.length > 120) {
      throw new AppError("筛选字段或搜索值无效", 400);
    }
    const spec = fields[field];
    const query = value.trim();
    if (!query) continue;
    conditions.push(`instr(lower(COALESCE(CAST(${spec.sql ?? spec} AS TEXT), '—')), lower(?)) > 0`);
    args.push(spec.numeric ? query.replaceAll(",", "") : query);
  }
}

export const numberText = value => `CASE WHEN (${value}) IS NOT NULL THEN rtrim(rtrim(printf('%.2f', ${value}), '0'), '.') END`;
export const numberField = sql => ({sql, numeric: true});
export const amountText = (amount, currency) => `(${numberText(amount)}) || CASE WHEN COALESCE(${currency}, '') = '' THEN '' ELSE ' ' || ${currency} END`;

export function dateText(value) {
  const date = `CASE WHEN ${value} < 1000000000000 THEN ${value} ELSE ${value} / 1000 END, 'unixepoch', '+8 hours'`;
  return `CASE WHEN ${value} THEN strftime('%Y-%m-%d %H:%M:%S', ${date}) || ' ' ||
    printf('%s/%d/%d %s', strftime('%Y', ${date}), strftime('%m', ${date}), strftime('%d', ${date}), strftime('%H:%M:%S', ${date})) END`;
}

const historyFields = {
  time: dateText("created_at"),
  actor: "COALESCE(NULLIF(actor, ''), '系统')",
};
const auditFields = {
  ...historyFields,
  action: `CASE entity_type WHEN 'staff' THEN '人员费率' WHEN 'sku' THEN 'SKU 规则'
    WHEN 'refund_alias' THEN '退款 SKU 别名' WHEN 'review' THEN '异常复核' ELSE action END`,
  target: "NULLIF(entity_id, '')",
  result: "detail",
};
const logFields = {
  ...historyFields,
  action: `CASE action WHEN 'login' THEN '登录' WHEN 'account_change' THEN '账号修改'
    WHEN 'scheduled_sync' THEN '定时同步' WHEN 'manual_sync' THEN '手动同步'
    WHEN 'background_sync' THEN '后台更新' WHEN 'request_error' THEN '接口错误' ELSE action END`,
  target: "NULLIF(target, '')",
  result: `CASE result WHEN 'success' THEN '成功' WHEN 'complete' THEN '本批完成' WHEN 'invoices' THEN '处理中 · CI'
    WHEN 'refunds' THEN '处理中 · 退款' WHEN 'invalid_credentials' THEN '账号或密码错误' WHEN 'error' THEN '失败' ELSE result END`,
};

export async function listAdminHistory(db, isAudit, page, filters) {
  const conditions = [], args = [];
  addListFilters(conditions, args, isAudit ? auditFields : logFields, filters);
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const rows = await all(db, `SELECT * FROM ${isAudit ? "audit" : "system_event"} ${where} ORDER BY id DESC LIMIT 51 OFFSET ?`,
    ...args, (page - 1) * 50);
  return {items: rows.slice(0, 50), has_more: rows.length > 50};
}
