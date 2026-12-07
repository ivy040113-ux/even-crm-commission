import seeds from "./rule-seeds.json";
import { AppError, chunks, dateMs, reference } from "./crm.js";
import { KIT_POLICY } from "./starter-kit.js";
import { isSettlementCurrency } from "./settlement-currency.js";

export const readJson = value => typeof value === "string" ? JSON.parse(value) : value;
export const round = (value, digits = 6) => Math.round((value + 1e-9) * 10 ** digits) / 10 ** digits;
export const statement = (db, sql, ...args) => db.prepare(sql).bind(...args);
export const all = async (db, sql, ...args) => (await statement(db, sql, ...args).all()).results;
export const one = async (db, sql, ...args) => statement(db, sql, ...args).first();
export const run = (db, sql, ...args) => statement(db, sql, ...args).run();

const commissionFields = ["starter_rate", "reorder_rate", "signing_fee", "signing_fee_currency"];
const terms = rule => Object.fromEntries(commissionFields.map(field => [field, rule?.[field] ?? null]));
const nameKey = value => (String(value || "").split(/[（(]/)[0].toLowerCase().normalize("NFKD")
  .replace(/\p{M}/gu, "").replace(/ł/g, "l").match(/[\p{L}\p{N}]+/gu) || []).sort().join(" ");

export function audit(db, actor, entity, id, action, data) {
  return statement(db, "INSERT INTO audit(entity_type,entity_id,action,actor,detail,created_at) VALUES (?,?,?,?,?,?)",
    entity, String(id), action, actor, JSON.stringify(data), Date.now());
}

async function crmStaff(crm) {
  return (await crm.all("sales_staff", {select: ["_id", "sales_agent", "status"]}))
    .map(row => ({staff_id: reference(row._id), name: row.sales_agent || reference(row._id), status: row.status}))
    .filter(row => row.staff_id).sort((a, b) => a.name.localeCompare(b.name));
}

function presetRules(staff) {
  return seeds.staff.map(([staff_name, starter_rate, reorder_rate, signing_fee, preset_currency, note]) => {
    const alias = seeds.staffAliases[staff_name];
    const matches = alias
      ? staff.filter(row => row.staff_id === alias || nameKey(row.name) === alias)
      : staff.filter(row => nameKey(row.name) === nameKey(staff_name));
    return {
      staff_id: /^\d+$/.test(alias || "") ? alias : matches.length === 1 ? matches[0].staff_id : null,
      staff_name, preset_name: staff_name, starter_rate, reorder_rate, signing_fee,
      signing_fee_currency: preset_currency,
      note, configured: false, rule_id: `preset:${staff_name}`,
    };
  });
}

function skuRows(overrides) {
  const map = new Map(seeds.sku.map(([sku_key, match_type, category, commissionable, kit_role, note]) =>
    [sku_key, {sku_key, match_type, category, commissionable, kit_role, note}]));
  for (const override of overrides) map.set(override.sku_key, {...map.get(override.sku_key), ...override});
  return [...map.values()];
}

function staffTimeline(current, records) {
  const first = records[0] && readJson(records[0].detail);
  const baseline = first?.previous || first || current;
  const versions = [{...terms(baseline), version_id: `staff:${current.staff_id}:initial`, effective_at: null}];
  const changes = records.map(row => {
    const {previous, ...after} = readJson(row.detail);
    const effectiveAt = dateMs(after.effective_from ? `${after.effective_from}T00:00:00+08:00` : null) ?? row.created_at;
    const next = terms(after);
    if (commissionFields.some(field => next[field] !== versions.at(-1)[field])) {
      versions.push({...next, version_id: `staff:${current.staff_id}:${row.id}`, effective_at: effectiveAt});
    }
    return {id: row.id, actor: row.actor, created_at: row.created_at, before: previous || null, after};
  });
  versions.sort((a, b) => (a.effective_at ?? -Infinity) - (b.effective_at ?? -Infinity));
  return {versions, changes};
}

async function configuredStaff(db) {
  const rows = await all(db, "SELECT id,data FROM rule WHERE kind='staff' ORDER BY id DESC");
  const result = new Map();
  for (const row of rows) {
    const value = readJson(row.data);
    if (!value.staff_id || result.has(value.staff_id)) continue;
    result.set(value.staff_id, {...value, configured: true, rule_id: row.id});
  }
  return result;
}

export async function refundSkuAliases(db) {
  const overrides = await all(db, "SELECT data FROM rule WHERE kind='refund_alias'");
  const aliases = Object.fromEntries(Object.entries(seeds.refund_aliases || {}).map(([key, values]) => [key, [...values]]));
  for (const row of overrides) {
    const value = readJson(row.data);
    aliases[value.refund_sku] = [value.crm_sku];
  }
  return aliases;
}

export async function rules(crm, db) {
  const [staff, configured, skuOverrides, refundAliases, audits] = await Promise.all([
    crmStaff(crm), configuredStaff(db),
    all(db, "SELECT data FROM rule WHERE kind='sku'"),
    refundSkuAliases(db),
    all(db, "SELECT id,entity_id,actor,detail,created_at FROM audit WHERE entity_type='staff' AND action='save' ORDER BY id"),
  ]);
  const auditMap = new Map();
  for (const row of audits) {
    if (!auditMap.has(row.entity_id)) auditMap.set(row.entity_id, []);
    auditMap.get(row.entity_id).push(row);
  }
  const presets = presetRules(staff);
  const merged = new Map();
  for (const preset of presets) if (preset.staff_id) merged.set(preset.staff_id, preset);
  for (const [id, value] of configured) merged.set(id, {...merged.get(id), ...value});
  const staffRules = [...merged.values()];
  const staffVersions = new Map(staffRules.map(rule => [rule.staff_id, {
    ...rule, versions: staffTimeline(rule, auditMap.get(rule.staff_id) || []).versions,
  }]));
  const skus = skuRows(skuOverrides.map(row => readJson(row.data)));
  return {
    staff, staffRules, staffVersions, skus, refundAliases,
    exact: new Map(skus.filter(row => row.match_type === "exact").map(row => [row.sku_key, row])),
    prefixes: skus.filter(row => row.match_type === "prefix").sort((a, b) => b.sku_key.length - a.sku_key.length),
  };
}

export function classify(sku, rule) {
  const normalized = String(sku || "").trim();
  return rule.exact.get(normalized) || rule.prefixes.find(row => normalized.startsWith(row.sku_key.replace(/^prefix:/, ""))) || null;
}

export async function configuredPeople(crm, db) {
  const data = await rules(crm, db);
  return data.staffRules.filter(row => row.staff_id).map(row => ({staff_id: row.staff_id, name: row.staff_name}))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function staffRuleHistory(db, staffId) {
  if (!staffId) throw new AppError("请选择销售");
  const rows = await all(db, "SELECT id,actor,detail,created_at FROM audit WHERE entity_type='staff' AND action='save' AND entity_id=? ORDER BY id", staffId);
  return {items: rows.map(row => {
    const {previous, ...after} = readJson(row.detail);
    return {id: row.id, actor: row.actor, created_at: row.created_at, before: previous || null, after};
  }).reverse()};
}

export async function saveStaffRule(crm, db, actor, data) {
  const staffId = String(data.staff_id || "");
  const starterRate = Number(data.starter_rate), reorderRate = Number(data.reorder_rate), signingFee = Number(data.signing_fee);
  const signingCurrency = String(data.signing_fee_currency || "").toUpperCase();
  if (!isSettlementCurrency(signingCurrency)) throw new AppError("结算币种仅支持 EUR 或 USD");
  if (!staffId || staffId.startsWith("manual:") || ![starterRate, reorderRate].every(value => Number.isFinite(value) && value >= 0 && value <= 1)
    || !Number.isFinite(signingFee) || signingFee < 0) {
    throw new AppError("请核对人员、费率和币种");
  }
  const current = await rules(crm, db);
  const existing = current.staffRules.find(row => row.staff_id === staffId);
  const crmName = current.staff.find(row => row.staff_id === staffId)?.name;
  if (!existing && !crmName) throw new AppError("请从 CRM 名单选择销售");
  const value = {
    staff_id: staffId, staff_name: existing?.staff_name || crmName,
    preset_name: existing?.preset_name || (seeds.staff.some(([name]) => name === data.preset_name) ? data.preset_name : undefined),
    starter_rate: starterRate, reorder_rate: reorderRate, signing_fee: signingFee,
    signing_fee_currency: signingCurrency,
    effective_from: null, note: String(data.note || "").slice(0, 500),
  };
  const previous = existing ? {...terms(existing), effective_from: existing.effective_from || null} : null;
  await db.batch([
    statement(db, "INSERT INTO rule(kind,id,data) VALUES('staff',?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data", staffId, JSON.stringify(value)),
    audit(db, actor, "staff", staffId, "save", {...value, previous}),
  ]);
  return {ok: true};
}

export async function saveSkuRule(crm, db, actor, data) {
  const current = await rules(crm, db);
  const sku = current.skus.find(row => row.sku_key === data.sku_key);
  if (!sku) throw new AppError("SKU 规则不存在", 404);
  const value = {...sku, commissionable: data.commissionable ? 1 : 0};
  await db.batch([
    statement(db, "INSERT INTO rule(kind,id,data) VALUES('sku',?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data", sku.sku_key, JSON.stringify(value)),
    audit(db, actor, "sku", sku.sku_key, "save", {...value, previous: sku}),
  ]);
  return {ok: true};
}

export async function saveRefundAlias(db, actor, data) {
  const refundSku = String(data.refund_sku || "").trim().toUpperCase();
  const crmSku = String(data.crm_sku || "").trim().toUpperCase();
  if (!/^[A-Z0-9._-]{1,64}$/.test(refundSku) || !/^[A-Z0-9._-]{1,64}$/.test(crmSku)) {
    throw new AppError("请填写有效的退款 SKU 和 CRM SKU");
  }
  const value = {refund_sku: refundSku, crm_sku: crmSku, note: String(data.note || "").slice(0, 500)};
  const previous = await one(db, "SELECT data FROM rule WHERE kind='refund_alias' AND id=?", refundSku);
  await db.batch([
    statement(db, "INSERT INTO rule(kind,id,data) VALUES('refund_alias',?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data", refundSku, JSON.stringify(value)),
    audit(db, actor, "refund_alias", refundSku, "save", {...value, previous: previous ? readJson(previous.data) : null}),
  ]);
  return {ok: true};
}

export async function reviewsForOrders(db, orderIds) {
  if (!orderIds.length) return new Map();
  const rows = await all(db, `SELECT data FROM rule WHERE kind='review'
    AND json_extract(data,'$.order_id') IN (SELECT value FROM json_each(?))`, JSON.stringify([...new Set(orderIds)]));
  return new Map(rows.map(row => {
    const value = readJson(row.data);
    return [`${value.order_id}:${value.review_type}`, value];
  }));
}

export async function saveReview(db, actor, data) {
  if (!data.order_id || !["kit_review", "kit_scope_review"].includes(data.code)
    || !["resolve", "ignore"].includes(data.action) || !String(data.note || "").trim()) {
    throw new AppError("请选择复核结论并填写备注");
  }
  if (data.action === "resolve" && !["special", "non_kit"].includes(data.resolution)) throw new AppError("请选择首包复核结论");
  let kitCheck = data.kit_check;
  if (typeof kitCheck === "string") {
    try { kitCheck = JSON.parse(kitCheck); } catch { throw new AppError("首包校验数据格式不正确"); }
  }
  if (!kitCheck || kitCheck.code !== data.code) throw new AppError("首包情况已变化，请刷新后复核", 409);
  const value = {
    order_id: data.order_id, review_type: data.code, decision: data.action === "resolve" ? "approved" : "rejected",
    resolution: data.resolution || null, note: String(data.note).trim().slice(0, 500), reviewed_by: actor, reviewed_at: Date.now(),
    kit_policy: KIT_POLICY, kit_check: JSON.stringify(kitCheck),
  };
  const id = `${data.order_id}:${data.code}`;
  const previous = await one(db, "SELECT data FROM rule WHERE kind='review' AND id=?", id);
  await db.batch([
    statement(db, "INSERT INTO rule(kind,id,data) VALUES('review',?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data", id, JSON.stringify(value)),
    audit(db, actor, "review", id, "save", {...value, previous: previous ? readJson(previous.data) : null}),
  ]);
  return {ok: true};
}

export async function saveOrderRuleSnapshots(db, rows) {
  const snapshots = rows.filter(row => row.order_id && row.staff_id && row.commission_rule).map(row => ({
    order_id: row.order_id, staff_id: row.staff_id, order_date: row.order_date, commission_rule: row.commission_rule,
  }));
  for (const group of chunks(snapshots, 100)) {
    await run(db, `INSERT OR IGNORE INTO order_commission_rule(order_id,staff_id,version_id,order_date,data,calculated_at)
      SELECT json_extract(value,'$.order_id'),json_extract(value,'$.staff_id'),json_extract(value,'$.commission_rule.version_id'),
        json_extract(value,'$.order_date'),json_extract(value,'$.commission_rule'),? FROM json_each(?)`, Date.now(), JSON.stringify(group));
  }
}

export async function orderRuleSnapshots(db, orderIds) {
  const result = new Map();
  if (!orderIds.length) return result;
  const rows = await all(db, `SELECT order_id,staff_id,data FROM order_commission_rule
    WHERE order_id IN (SELECT value FROM json_each(?)) ORDER BY calculated_at,version_id`, JSON.stringify([...new Set(orderIds)]));
  for (const row of rows) {
    const key = `${row.order_id}:${row.staff_id}`;
    if (!result.has(key)) result.set(key, readJson(row.data));
  }
  return result;
}
