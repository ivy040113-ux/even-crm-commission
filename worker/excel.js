import { strToU8, zipSync } from "fflate";

const xml = value => String(value ?? "").replace(/[&<>"']/g, char => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&apos;"}[char]));
const time = value => value ? new Date(Number(value) < 1e12 ? Number(value) * 1000 : Number(value)).toLocaleString("zh-CN", {timeZone: "Asia/Shanghai", hour12: false}) : "";
const kind = value => ({ci: "CI 发货计提", refund: "退款冲减", signing_reversal: "签约费冲回"}[value] || value);
const column = index => {
  let value = "";
  for (let number = index + 1; number > 0; number = Math.floor((number - 1) / 26)) value = String.fromCharCode(65 + (number - 1) % 26) + value;
  return value;
};

function sheetXml(rows, columns = null) {
  const headers = columns?.length ? columns : [...new Set(rows.flatMap(row => Object.keys(row)))];
  const table = [headers, ...rows.map(row => headers.map(header => row[header]))];
  const body = table.map((row, rowIndex) => `<row r="${rowIndex + 1}">${row.map((value, columnIndex) => {
    const ref = `${column(columnIndex)}${rowIndex + 1}`;
    if (typeof value === "number" && Number.isFinite(value)) return `<c r="${ref}"><v>${value}</v></c>`;
    return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xml(value)}</t></is></c>`;
  }).join("")}</row>`).join("");
  const widths = headers.map((header, index) => `<col min="${index + 1}" max="${index + 1}" width="${Math.min(48, Math.max(12, String(header).length * 2 + 4))}" customWidth="1"/>`).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols>${widths}</cols><sheetData>${body}</sheetData><autoFilter ref="A1:${column(Math.max(0, headers.length - 1))}${Math.max(1, table.length)}"/></worksheet>`;
}

function workbookBuffer(sheets) {
  const entries = Object.entries(sheets), files = {};
  files["[Content_Types].xml"] = strToU8(`<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${entries.map((_, index) => `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>`);
  files["_rels/.rels"] = strToU8(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  files["xl/workbook.xml"] = strToU8(`<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${entries.map(([name], index) => `<sheet name="${xml(name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join("")}</sheets></workbook>`);
  files["xl/_rels/workbook.xml.rels"] = strToU8(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries.map((_, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join("")}</Relationships>`);
  entries.forEach(([, sheet], index) => { files[`xl/worksheets/sheet${index + 1}.xml`] = strToU8(sheetXml(sheet.rows, sheet.headers)); });
  return zipSync(files, {level: 6});
}

const state = row => row.issues.length ? "待复核" : row.entry_kind === "ci" ? "已计提" : "已冲减";
const orderType = row => ({first: "首包", reorder: "Reorder"}[row.order_kind] || "");

export function accrualWorkbook(period, entries, summary) {
  const monthly = summary.staff.map(row => ({
    月份: period, 销售: row.staff_name, 结算币种: row.currency, CI数: row.ci_count, 订单数: row.order_count,
    计佣基数: row.base_amount, 商品计提: row.shipment_amount, 退款冲减: row.refund_amount, 签约费净额: row.signing_fee,
    净计提: row.net_amount, 待复核: row.issue_count,
  }));
  const ledger = entries.map(row => ({
    类型: kind(row.entry_kind), 月份: row.period, 单据日期: time(row.occurred_at), 发货时间: time(row.data.shipped_at),
    CI号: row.ci_no, 订单号: row.order_name || row.order_id, 门店: row.data.store_name, 销售: row.staff_name, 首复购: orderType(row),
    结算币种: row.currency, 原币: row.data.fx?.original_currency || row.currency, 原币计佣基数: row.data.fx?.original_base_amount,
    折算汇率: row.data.fx?.rate, 牌价日期: row.data.fx?.quote_date, 汇率来源: row.data.fx?.source === "BOC" ? "中国银行折算价" : "",
    计佣基数: row.base_amount, 费率: row.rate, 商品佣金: row.commission_amount,
    签约费: row.signing_fee, 签约费币种: row.signing_currency, 状态: state(row), 规则版本: row.rule_version,
    待复核原因: row.issues.join("；"), 来源ID: row.source_id, 计提ID: row.entry_id,
  }));
  const lines = entries.filter(row => row.entry_kind === "ci").flatMap(row => (row.data.lines || []).map(line => ({
    月份: row.period, CI号: row.ci_no, 订单号: row.order_name || row.order_id, 销售: row.staff_name, SKU: line.sku, 商品: line.title,
    原订单数量: line.order_qty, 发货数量: line.qty, 单价: line.price, 折扣: line.discount, 折后金额: line.amount, 币种: row.data.fx?.original_currency || row.currency,
    是否计佣: line.included ? "是" : "否", 计佣说明: line.reason, 费率: row.rate,
    原订单行ID: line.order_line_id, CI商品行ID: line.ci_item_id,
  })));
  const refunds = entries.filter(row => row.entry_kind !== "ci").map(row => ({
    类型: kind(row.entry_kind), 月份: row.period, CreditNote: row.data.cn_no, 订单号: row.order_name || row.order_id,
    原CI: row.ci_no, 销售: row.staff_name, 退款SKU: row.data.refund_sku, 原SKU: row.data.original_sku, 匹配方式: row.data.match_method,
    冲减基数: row.base_amount, 商品佣金冲减: row.commission_amount, 结算币种: row.currency,
    原币: row.data.fx?.original_currency || row.currency, 原币冲减基数: row.data.fx?.original_base_amount,
    折算汇率: row.data.fx?.rate, 牌价日期: row.data.fx?.quote_date,
    签约费冲回: row.signing_fee, 签约费币种: row.signing_currency, 状态: state(row), 原CI台账ID: row.data.original_ci_entry_id,
  }));
  const exceptions = ledger.filter(row => row.状态 === "待复核");
  const ledgerHeaders = ["类型","月份","单据日期","发货时间","CI号","订单号","门店","销售","首复购","原币","原币计佣基数","结算币种","折算汇率","牌价日期","汇率来源","计佣基数","费率","商品佣金","签约费","签约费币种","状态","规则版本","待复核原因","来源ID","计提ID"];
  return {buffer: workbookBuffer({
    "月度汇总": {rows: monthly, headers: ["月份","销售","结算币种","CI数","订单数","计佣基数","商品计提","退款冲减","签约费净额","净计提","待复核"]},
    "统一计提台账": {rows: ledger, headers: ledgerHeaders},
    "CI商品明细": {rows: lines, headers: ["月份","CI号","订单号","销售","SKU","商品","原订单数量","发货数量","单价","折扣","折后金额","币种","是否计佣","计佣说明","费率","原订单行ID","CI商品行ID"]},
    "退款冲减": {rows: refunds, headers: ["类型","月份","CreditNote","订单号","原CI","销售","退款SKU","原SKU","匹配方式","原币","原币冲减基数","结算币种","折算汇率","牌价日期","冲减基数","商品佣金冲减","签约费冲回","签约费币种","状态","原CI台账ID"]},
    "待复核": {rows: exceptions, headers: ledgerHeaders},
  }), fileName: `发票佣金计提_${period}.xlsx`};
}
