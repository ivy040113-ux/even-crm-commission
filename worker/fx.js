import { AppError, chinaDate, currentMonth, monthCheck, relativeMonth } from "./crm.js";
import { one, round, run } from "./rules.js";
import { isSettlementCurrency } from "./settlement-currency.js";

const BANK_URL = "https://www.boc.cn/sourcedb/whpj/";
const bankCurrencies = new Map(Object.entries({
  美元: "USD", 欧元: "EUR", 港币: "HKD", 澳门元: "MOP", 新加坡元: "SGD", 英镑: "GBP",
  澳大利亚元: "AUD", 新西兰元: "NZD", 加拿大元: "CAD", 日元: "JPY", 瑞士法郎: "CHF",
  瑞典克朗: "SEK", 丹麦克朗: "DKK", 挪威克朗: "NOK", 波兰兹罗提: "PLN", 捷克克朗: "CZK",
  匈牙利福林: "HUF", 韩元: "KRW", 韩国元: "KRW", 泰国铢: "THB", 新台币: "TWD",
  林吉特: "MYR", 印尼卢比: "IDR", 菲律宾比索: "PHP", 印度卢比: "INR", 越南盾: "VND",
  阿联酋迪拉姆: "AED", 沙特里亚尔: "SAR", 卡塔尔里亚尔: "QAR", 科威特第纳尔: "KWD",
  以色列谢克尔: "ILS", 南非兰特: "ZAR", 土耳其里拉: "TRY", 卢布: "RUB", 墨西哥比索: "MXN",
  巴西雷亚尔: "BRL", 文莱元: "BND", 蒙古图格里特: "MNT", 尼泊尔卢比: "NPR",
  巴基斯坦卢比: "PKR", 柬埔寨瑞尔: "KHR", 塞尔维亚第纳尔: "RSD", 哈萨克斯坦坚戈: "KZT",
  罗马尼亚列伊: "RON", 赞比亚克瓦查: "ZMW", 毛里求斯卢比: "MUR",
}));
// Only holidays that can affect the last trading weekday are needed here.
// 2025: https://www.chinamoney.com.cn/chinese/rdgz/20241220/3023080.html
// 2026: https://www.chinamoney.com.cn/chinese/rdgz/20251218/3254567.html
// 2027: https://www.gov.cn/zhengce/content/202611/content_7085101.htm
const monthEndOverrides = {"2025-01": "2025-01-27"};
// BOC public quote table, 2026/11/30 09:44:14. Units are CNY per 100 foreign currency units.
// https://www.boc.cn/sourcedb/whpj/?t=1344828703140
const novemberQuotes = Object.fromEntries(Object.entries({
  USD: 670.8, HKD: 85.66, AUD: 444.06, EUR: 730.6, JPY: 4.1934, GBP: 875.25,
  CAD: 468.76, SGD: 517.93, NZD: 365.07, CHF: 799.37, THB: 19.68, KRW: 0.4991,
}).map(([currency, rate]) => [currency, {rate, source: "BOC", time: "09:44:14"}]));

export function monthEndTradingDay(period) {
  monthCheck(period);
  if (period < "2025-01" || period > "2027-12") return null;
  if (monthEndOverrides[period]) return monthEndOverrides[period];
  const date = new Date(Date.parse(relativeMonth(period, 1) + "-01") - 86_400_000);
  while (date.getUTCDay() === 0 || date.getUTCDay() === 6) date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

export function parseBankQuotes(html, quoteDate) {
  const quotes = {};
  for (const row of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...row[1].matchAll(/<td\b[^>]*>([^<]*)<\/td>/gi)].map(cell => cell[1].trim());
    const currency = bankCurrencies.get(cells[0]);
    const stamp = cells[6]?.replaceAll("/", "-");
    const rate = Number(cells[5]);
    if (currency && stamp?.startsWith(quoteDate) && stamp.slice(11, 16) >= "09:30"
      && Number.isFinite(rate) && rate > 0 && !quotes[currency]) {
      quotes[currency] = {rate, source: "BOC", time: stamp.slice(11)};
    }
  }
  return quotes;
}

export async function monthQuotes(db, period) {
  const row = await one(db, "SELECT quote_date,quotes,revision FROM month_fx WHERE period=?", period);
  const published = period === "2026-11" ? novemberQuotes : {};
  return {quote_date: row?.quote_date || monthEndTradingDay(period), quotes: {...published, ...JSON.parse(row?.quotes || "{}")}, revision: row?.revision || 0};
}

export async function captureMonthEndQuotes(db, now = Date.now()) {
  const local = new Date(now + 8 * 3600000), today = chinaDate(now);
  const period = today.slice(0, 7);
  if (local.getUTCHours() < 16 || monthEndTradingDay(period) !== today) return;
  const saved = await monthQuotes(db, period);
  if (saved.revision > 0) return;
  try {
    const response = await fetch(BANK_URL, {signal: AbortSignal.timeout(8000), redirect: "error"});
    if (!response.ok) return;
    const quotes = parseBankQuotes(await response.text(), today);
    if (!quotes.USD || !quotes.EUR || !quotes.SGD) return;
    await run(db, "INSERT OR IGNORE INTO month_fx VALUES(?,?,?,1,?)", period, today, JSON.stringify(quotes), now);
  } catch {
    // The next scheduled call can retry on the same trading day.
  }
}

export async function saveMonthQuotes(db, actor, data) {
  const period = monthCheck(data.period), date = String(data.quote_date || "");
  const timestamp = Date.parse(date + "T00:00:00Z");
  if (!date.startsWith(period + "-") || !Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== date
    || date > chinaDate() || (monthEndTradingDay(period) && date !== monthEndTradingDay(period))) {
    throw new AppError("请选择该月最后一个外汇交易工作日");
  }
  const quotes = {};
  const entries = Object.entries(data.quotes || {});
  if (!entries.length || entries.length > 70) throw new AppError("请输入中行折算价");
  for (const [currency, value] of entries) {
    const rate = Number(value);
    if (!/^[A-Z]{3}$/.test(currency) || currency === "CNY" || !(rate > 0 && rate <= 1_000_000)) throw new AppError("请核对币种和中行折算价");
    quotes[currency] = {rate, source: "BOC", entered_by: actor};
  }
  await run(db, `INSERT INTO month_fx VALUES(?,?,?,1,?) ON CONFLICT(period) DO UPDATE SET
    quote_date=excluded.quote_date, quotes=CASE WHEN month_fx.quote_date=excluded.quote_date
      THEN json_patch(month_fx.quotes,excluded.quotes) ELSE excluded.quotes END,
    revision=month_fx.revision+1, updated_at=excluded.updated_at`, period, date, JSON.stringify(quotes), Date.now());
  return monthQuotes(db, period);
}

export function sourceEntry(entry) {
  const fx = entry.data.fx;
  if (!fx) return entry;
  return {...entry, currency: fx.original_currency, base_amount: fx.original_base_amount,
    commission_amount: fx.original_commission_amount, signing_fee: fx.original_signing_fee ?? entry.signing_fee,
    signing_currency: fx.original_signing_currency ?? entry.signing_currency, issues: entry.issues.filter(issue => issue !== fx.issue)};
}

export function settleEntries(entries, month, closed) {
  const normalized = currency => String(currency || "").trim().toUpperCase();
  const quote = currency => currency === "CNY" ? 100 : month.quotes[currency]?.rate;
  return entries.map(entry => {
    const source = normalized(entry.currency), configured = normalized(entry.signing_currency);
    const target = isSettlementCurrency(configured) ? configured : null;
    const fx = {original_currency: source, original_base_amount: entry.base_amount, original_commission_amount: entry.commission_amount};
    const row = {...entry, currency: target, signing_currency: target, data: {...entry.data, fx}};
    if (entry.issues.length || entry.base_amount == null) return row;
    if (!target) {
      fx.issue = "销售结算币种须为 EUR 或 USD";
      fx.original_signing_fee = entry.signing_fee;
      fx.original_signing_currency = entry.signing_currency;
      return {...row, base_amount: null, commission_amount: null, signing_fee: null, issues: [fx.issue]};
    }
    const rate = source === target ? 1 : closed && source ? quote(source) / quote(target) : NaN;
    if (entry.entry_kind === "signing_reversal") return row;
    if (!(Number.isFinite(rate) && rate > 0)) {
      fx.issue = !closed ? "待月末汇率" : `缺少月末中行折算价（${source} → ${target}）`;
      fx.quote_date = month.quote_date;
      return {...row, base_amount: null, commission_amount: null, issues: [...entry.issues, fx.issue]};
    }
    fx.rate = rate;
    if (source !== target) Object.assign(fx, {quote_date: month.quote_date, source: "BOC", from_quote: quote(source), to_quote: quote(target)});
    return {...row, base_amount: round(entry.base_amount * rate), commission_amount: round(entry.base_amount * entry.rate * rate)};
  });
}

export const fxRevisionSQL = `CASE WHEN invoice_refresh.period<? THEN 1+COALESCE(
  (SELECT revision FROM month_fx WHERE month_fx.period=invoice_refresh.period),0) ELSE 0 END`;
