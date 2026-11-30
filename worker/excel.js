import { strToU8, zipSync } from "fflate";
import { AppError, chinaDate, monthCheck } from "./crm.js";
import { all, applicableStaff, one, readJson, staffRevisionSQL } from "./finance.js";
import { settlementPreview } from "./preview.js";

const xml = value=>String(value??"").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,"")
  .replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&apos;"}[c]));
const col = i=>String.fromCharCode(65+i);
const xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const relational="http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const packageRel="http://schemas.openxmlformats.org/package/2006/relationships";
const type="application/vnd.openxmlformats-officedocument.spreadsheetml";
const declaration='<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

function worksheet(data) {
  return declaration+`<worksheet xmlns="${xmlns}"><sheetViews><sheetView workbookViewId="0">
    <pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
    <sheetData>${data.map((row,i)=>`<row r="${i+1}">${row.map((cell,j)=>{
      const position=col(j)+(i+1), style=i===0?' s="1"':"";
      if (typeof cell==="number"&&Number.isFinite(cell)) return `<c r="${position}"${style}><v>${cell}</v></c>`;
      return `<c r="${position}" t="inlineStr"${style}><is><t xml:space="preserve">${xml(cell)}</t></is></c>`;
    }).join("")}</row>`).join("")}</sheetData></worksheet>`;
}

export function workbook(tabs) {
  const files={
    "[Content_Types].xml":declaration+`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/xl/workbook.xml" ContentType="${type}.sheet.main+xml"/>
      <Override PartName="/xl/styles.xml" ContentType="${type}.styles+xml"/>
      ${tabs.map((_,i)=>`<Override PartName="/xl/worksheets/sheet${i+1}.xml" ContentType="${type}.worksheet+xml"/>`).join("")}</Types>`,
    "_rels/.rels":declaration+`<Relationships xmlns="${packageRel}"><Relationship Id="rId1" Type="${relational}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    "xl/workbook.xml":declaration+`<workbook xmlns="${xmlns}" xmlns:r="${relational}"><sheets>${tabs.map(([name],i)=>
      `<sheet name="${xml(name)}" sheetId="${i+1}" r:id="rId${i+1}"/>`).join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels":declaration+`<Relationships xmlns="${packageRel}">${tabs.map((_,i)=>
      `<Relationship Id="rId${i+1}" Type="${relational}/worksheet" Target="worksheets/sheet${i+1}.xml"/>`).join("")}
      <Relationship Id="rId${tabs.length+1}" Type="${relational}/styles" Target="styles.xml"/></Relationships>`,
    "xl/styles.xml":declaration+`<styleSheet xmlns="${xmlns}"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font>
      <font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill>
      <fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF006185"/><bgColor indexed="64"/></patternFill></fill></fills>
      <borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf/><xf fontId="1" fillId="2" applyFont="1" applyFill="1"/></cellXfs>
      <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
  };
  for (const [i,[,rows]] of tabs.entries()) files[`xl/worksheets/sheet${i+1}.xml`]=worksheet(rows);
  return zipSync(Object.fromEntries(Object.entries(files).map(([name,value])=>[name,strToU8(value)])),{level:3});
}

export async function exportPeriod(db,specified) {
  const period=monthCheck(specified);
  const {items:monthly,preview}=await settlementPreview(db,new URLSearchParams({period}));
  const updating="月度佣金正在更新，请稍后导出";
  if (preview.phase!=="ready") throw new AppError(updating,409);
  if (!monthly.length) throw new AppError("该月没有应付佣金记录",404);
  const records=await all(db,`SELECT i.data FROM preview_item i WHERE i.period=? AND i.eligible=1
    AND ${applicableStaff("i.staff_id")} ORDER BY i.staff_id,i.order_id`,period);
  if (!await one(db,`SELECT version FROM preview_month WHERE period=? AND version=? AND phase='ready'
      AND staff_rev=(${staffRevisionSQL})`,period,preview.version)) throw new AppError(updating,409);
  const sums=[["销售","结算币种","订单数","计算佣金","退款调整","应付佣金","结转下月"]];
  const lines=[["订单号","佣金ID","销售","行类型","订单类型","下单日","全额回款月","订单原币","计佣净额","费率","商品佣金","签约费","签约币种","退款冲减","结算金额","结算币种"]];
  const products=[["订单号","佣金ID","销售","订单行ID","SKU","商品类别","数量","首包角色","折前金额","折扣","计佣净额","折扣来源","订单原币"]];
  const exchange=[["结算月","销售","源币种","目标币种","汇率","100外币折人民币(源)","100外币折人民币(目标)","汇率日期","来源"]];
  const quotes=new Map();
  for (const record of records) {
    const line=readJson(record.data), d=readJson(line.detail);
    lines.push([line.order_name,line.commission_id,line.staff_name,"订单",line.order_kind,line.order_date?chinaDate(line.order_date):"",line.paid_month,
      line.currency,line.net_base_usd,line.rate,line.commission_usd,line.signing_fee_due,line.signing_fee_currency,line.refund_before_usd,
      line.settlement_amount,line.settlement_currency]);
    for (const item of d.line_details||[]) products.push([line.order_name,line.commission_id,line.staff_name,item.line_id,item.sku,item.category,item.qty,item.kit_role,
      item.gross_usd,item.discount_usd,item.net_usd,item.discount_source,line.currency]);
    for (const q of line.exchange_snapshot||[]) {
      quotes.set(JSON.stringify([line.staff_id,q.source,q.target]),[period,line.staff_name,q.source,q.target,q.rate,
        q.source_cny_per_100,q.target_cny_per_100,q.rate_date,q.source_name]);
    }
  }
  for (const row of monthly) {
    sums.push([row.staff_name,row.currency,row.order_count,row.original_amount,row.adjustment_amount,row.payable_amount,row.pending_offset]);
    for (const a of row.adjustments||[]) lines.push([a.order_name,"",row.staff_name,"冲减","",null,period,
      null,null,null,null,null,null,null,-a.applied,row.currency]);
  }
  exchange.push(...quotes.values());
  return new Response(workbook([["销售汇总",sums],["订单明细",lines],["商品明细",products],["汇率与口径",exchange]]),{headers:{
    "Content-Type":type+".sheet",
    "Content-Disposition":"attachment; filename*=UTF-8''"+encodeURIComponent("CRM佣金结算_"+period+".xlsx"),
    "Cache-Control":"private, no-store",
  }});
}
