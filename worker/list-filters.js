import { AppError } from "./crm.js";
import { all } from "./rules.js";

export function readListFilters(url) {
  const raw = url.searchParams.get("filters");
  if (!raw) return {};
  const filters = JSON.parse(raw);
  if (!filters || typeof filters !== "object" || Array.isArray(filters)) throw new AppError("筛选条件格式有误", 400);
  return filters;
}

export function readListOption(url) {
  if (!url.searchParams.has("option_field")) return null;
  return {field: url.searchParams.get("option_field"), q: url.searchParams.get("option_q")?.trim().slice(0, 120) || ""};
}

function fieldSpec(fields, field) {
  if (!Object.hasOwn(fields, field)) throw new AppError("筛选字段无效", 400);
  const spec = fields[field];
  return typeof spec === "string" ? {sql: spec} : spec;
}

const searchText = sql => `COALESCE(NULLIF(TRIM(CAST(${sql} AS TEXT)), ''), '—')`;
const contains = sql => `instr(lower(${sql}), lower(?)) > 0`;
const optionValue = spec => searchText(spec.option || spec.sql);

function validDay(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000-")) return false;
  const day = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

export function addListFilters(conditions, args, fields, filters, omit) {
  for (const [field, filter] of Object.entries(filters)) {
    const spec = fieldSpec(fields, field);
    const structured = typeof filter === "object" && filter !== null;
    if (structured && (Object.hasOwn(filter, "from") || Object.hasOwn(filter, "to"))) {
      const {from = "", to = ""} = filter;
      if (!spec.day || (from !== "" && !validDay(from)) || (to !== "" && !validDay(to)) || (from && to && from > to)) {
        throw new AppError("日期范围无效，请检查开始和结束日期", 400);
      }
      if (field !== omit) {
        if (from) { conditions.push(`(${spec.day}) >= ?`); args.push(from); }
        if (to) { conditions.push(`(${spec.day}) <= ?`); args.push(to); }
      }
      continue;
    }
    const exact = structured && Object.hasOwn(filter, "exact");
    const value = exact ? filter.exact : filter;
    if (typeof value !== "string" || value.length > 120) throw new AppError("搜索值无效", 400);
    let query = value.trim();
    if (!query || field === omit) continue;
    if (spec.numeric) query = query.replaceAll(",", "");
    if (!query) continue;
    if (exact) {
      const match = `${optionValue(spec)} = ?`;
      conditions.push(spec.values ? `EXISTS (SELECT 1 FROM ${spec.values} WHERE ${spec.valid} AND ${match})` : match);
    } else {
      conditions.push(contains(searchText(spec.sql)));
    }
    args.push(query);
  }
}

export async function selectListOptions(db, {scope = "", source, conditions, args}, fields, option) {
  const spec = fieldSpec(fields, option.field);
  const from = spec.values ? `${source}, ${spec.values}` : source;
  const where = [...conditions, ...(spec.valid ? [spec.valid] : [])];
  const query = spec.numeric ? option.q.replaceAll(",", "") : option.q;
  const rows = await all(db, `${scope} SELECT DISTINCT option_value FROM (
    SELECT ${optionValue(spec)} option_value FROM ${from} ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
  ) WHERE LENGTH(option_value) <= 120 AND ${contains("option_value")}
  ORDER BY option_value = '—', lower(option_value), option_value LIMIT 21`, ...args, query);
  return {options: rows.slice(0, 20).map(row => row.option_value), more: rows.length > 20};
}

export const numberText = value => `CASE WHEN (${value}) IS NOT NULL THEN rtrim(rtrim(printf('%.2f', ${value}), '0'), '.') END`;
export const numberField = sql => ({sql, numeric: true});
export const amountText = (amount, currency) => `(${numberText(amount)}) || CASE WHEN COALESCE(${currency}, '') = '' THEN '' ELSE ' ' || ${currency} END`;

export function dateField(value) {
  const date = `CASE WHEN ${value} < 1000000000000 THEN ${value} ELSE ${value} / 1000 END, 'unixepoch', '+8 hours'`;
  const day = `CASE WHEN ${value} THEN strftime('%Y-%m-%d', ${date}) END`;
  return {
    sql: `CASE WHEN ${value} THEN strftime('%Y-%m-%d %H:%M:%S', ${date}) || ' ' ||
      printf('%s/%d/%d %s', strftime('%Y', ${date}), strftime('%m', ${date}), strftime('%d', ${date}), strftime('%H:%M:%S', ${date})) END`,
    option: day,
    day,
  };
}

const resultField = sql => ({
  sql,
  values: `json_tree(CASE WHEN json_valid(${sql}) THEN ${sql} ELSE json_array(${sql}) END) candidate`,
  valid: "candidate.atom IS NOT NULL",
  option: "CASE candidate.type WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ELSE candidate.atom END",
});
const historyFields = {
  time: dateField("created_at"),
  actor: "COALESCE(NULLIF(actor, ''), '系统')",
};
const auditFields = {
  ...historyFields,
  action: `CASE entity_type WHEN 'staff' THEN '人员费率' WHEN 'sku' THEN 'SKU 规则'
    WHEN 'refund_alias' THEN '退款 SKU 别名' WHEN 'review' THEN '异常复核' ELSE action END`,
  target: "NULLIF(entity_id, '')",
  result: resultField("detail"),
};
const logFields = {
  ...historyFields,
  action: `CASE action WHEN 'login' THEN '登录' WHEN 'account_change' THEN '账号修改'
    WHEN 'scheduled_sync' THEN '定时同步' WHEN 'manual_sync' THEN '手动同步'
    WHEN 'background_sync' THEN '后台更新' WHEN 'request_error' THEN '接口错误' ELSE action END`,
  target: "NULLIF(target, '')",
  result: resultField(`CASE result WHEN 'success' THEN '成功' WHEN 'complete' THEN '本批完成' WHEN 'invoices' THEN '处理中 · CI'
    WHEN 'refunds' THEN '处理中 · 退款' WHEN 'invalid_credentials' THEN '账号或密码错误' WHEN 'error' THEN '失败' ELSE result END`),
};

export async function listAdminHistory(db, isAudit, page, filters, option) {
  const conditions = [], args = [];
  const fields = isAudit ? auditFields : logFields, source = isAudit ? "audit" : "system_event";
  addListFilters(conditions, args, fields, filters, option?.field);
  if (option) return selectListOptions(db, {source, conditions, args}, fields, option);
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const rows = await all(db, `SELECT * FROM ${source} ${where} ORDER BY id DESC LIMIT 51 OFFSET ?`,
    ...args, (page - 1) * 50);
  return {items: rows.slice(0, 50), has_more: rows.length > 50};
}
