from __future__ import annotations

import io
import json
import unicodedata
from datetime import datetime
from copy import copy

from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

from . import database, finance

HEADER_BG = "006185"
LIGHT_BG = "D9F3FD"
WHITE = "FFFFFF"
GRAY = "808080"
NUM = '#,##0.00;(#,##0.00);"-"'
PCT = '0.00%'


def display_width(value):
    return sum(2 if unicodedata.east_asian_width(ch) in ("F", "W") else 1 for ch in str(value or ""))


def fit_columns(ws, max_w=42):
    for col in range(1, ws.max_column + 1):
        values = [ws.cell(row, col).value for row in range(1, min(ws.max_row, 300) + 1)]
        width = max((display_width(v) for v in values if v is not None), default=8) + 3
        ws.column_dimensions[get_column_letter(col)].width = max(8, min(width, max_w))


def title(ws, text, columns, subtitle=None):
    ws.sheet_view.showGridLines = False
    ws.merge_cells(start_row=1, start_column=1, end_row=1, end_column=columns)
    for col in range(1, columns + 1):
        cell = ws.cell(1, col)
        cell.fill = PatternFill("solid", fgColor=HEADER_BG)
        cell.font = Font(name="微软雅黑", size=12, bold=True, color=WHITE)
    ws.cell(1, 1, text).alignment = Alignment(vertical="center")
    ws.row_dimensions[1].height = 25
    if subtitle:
        ws.merge_cells(start_row=2, start_column=1, end_row=2, end_column=columns)
        ws.cell(2, 1, subtitle).font = Font(name="微软雅黑", size=10, color=GRAY, italic=True)


def header(ws, row, labels):
    for col, label in enumerate(labels, 1):
        cell = ws.cell(row, col, label)
        cell.fill = PatternFill("solid", fgColor=LIGHT_BG)
        cell.font = Font(name="微软雅黑", size=10, bold=True)
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        cell.border = Border(bottom=Side(style="thin", color="D0D8E8"))


def body_style(ws, start_row):
    for row in ws.iter_rows(min_row=start_row):
        for cell in row:
            cell.font = Font(name="微软雅黑", size=10)
            cell.alignment = Alignment(vertical="center", wrap_text=False,
                                       horizontal="right" if isinstance(cell.value, (int, float)) else "left")
            if isinstance(cell.value, float):
                cell.number_format = NUM


def date_text(value):
    if not value:
        return ""
    return datetime.fromtimestamp(value / 1000, tz=finance.CN_TZ).strftime("%Y-%m-%d")


def settlement_export(period=None, batch_id=None):
    conn = database.connect()
    try:
        return _settlement_export(conn, period, batch_id)
    finally:
        conn.close()


def _settlement_export(conn, period=None, batch_id=None):
    where, params = ("b.period=?", [period]) if period else ("b.batch_id=?", [batch_id])
    batches = [dict(r) for r in conn.execute(f"SELECT b.* FROM settlement_batch b WHERE {where} ORDER BY b.currency,b.staff_name", params)]
    if not batches:
        raise ValueError("该期间没有已生成的结算批次")
    batch_ids = [b["batch_id"] for b in batches]
    placeholders = ",".join("?" * len(batch_ids))
    lines = [dict(r) for r in conn.execute(f"SELECT l.*,b.staff_name FROM settlement_line l JOIN settlement_batch b ON b.batch_id=l.batch_id WHERE l.batch_id IN ({placeholders}) ORDER BY b.staff_name,l.order_date,l.line_id", batch_ids)]
    wb = Workbook()
    ws = wb.active
    ws.title = "销售汇总"
    labels = ["销售", "结算币种", "订单数", "商品佣金(结算币)", "签约费(原币)", "原始应付", "本期可用退款/调整", "本期应付", "结转下月", "状态", "支付编号"]
    status_text = "/".join(sorted({b["status"] for b in batches}))
    title(ws, f"CRM 销售佣金结算 · {batches[0]['period']} · {status_text}", len(labels), "金额按订单级两位小数及批次汇率快照。仅纳入所选月份全额回款的合格订单。")
    header(ws, 4, labels)
    for idx, b in enumerate(batches, 5):
        originals = [l for l in lines if l["batch_id"] == b["batch_id"] and l["line_kind"] == "original"]
        product_settlement = round(sum(json.loads(l["detail"] or "{}").get("product_amount", 0) for l in originals), 2)
        signing = round(sum(l["signing_fee"] or 0 for l in originals), 2)
        available_adjustment = round(b["adjustment_amount"] or 0, 2)
        ws.append([b["staff_name"], b["currency"], len(originals), product_settlement, signing,
                   b["original_amount"], available_adjustment, None, b["pending_offset"], b["status"], b["payment_ref"]])
        ws.cell(idx, 8, f"=MAX(0,F{idx}+G{idx})")
        ws.cell(idx, 9).number_format = NUM
        for col in [4, 6, 7, 8, 9]:
            ws.cell(idx, col).number_format = NUM
    body_style(ws, 5)
    ws.freeze_panes = "A5"
    ws.auto_filter.ref = f"A4:K{ws.max_row}"
    fit_columns(ws)

    detail = wb.create_sheet("订单明细")
    dlabels = ["订单号", "销售", "行类型", "订单类型", "首包配置", "下单日期", "全额回款月", "计佣净额(订单原币)", "费率", "商品佣金(订单原币)", "签约费", "签约费币种", "调整前佣金(订单原币)", "已扣退款(订单原币)", "订单原币→结算币汇率", "结算金额", "结算币种", "来源批次/调整", "说明", "订单原币"]
    title(detail, "订单佣金明细", len(dlabels), "原始订单与退款/人工调整分行列示；负数表示冲减，不用新汇率改写历史已结算本金。")
    header(detail, 4, dlabels)
    for line in lines:
        d = json.loads(line["detail"] or "{}")
        b = next(b for b in batches if b["batch_id"] == line["batch_id"])
        source_currency = d.get("source_currency") or b["currency"]
        fx = (b["fx_snapshot"] and json.loads(b["fx_snapshot"]).get(f"{source_currency}-{b['currency']}"))
        if line["line_kind"] == "original":
            note = "；".join([d.get("payment_source", ""), d.get("order_kind", ""), d.get("kit_type", "")])
        else:
            note = d.get("reason") or d.get("refund_key") or "退款/人工调整"
        detail.append([line["order_name"], line["staff_name"], line["line_kind"], d.get("order_kind"), d.get("kit_type"),
                       date_text(line["order_date"]), line["paid_month"], line["net_base_usd"], line["rate"], line["commission_usd"],
                       line["signing_fee"], (d.get("signing_fee_currency") if line["line_kind"] == "original" else b["currency"]),
                       d.get("pre_refund_commission_usd"), d.get("refund_before_usd"), fx.get("rate") if fx else None,
                       line["amount"], line["currency"], line["source_batch_id"] or d.get("adjustment_id"), note, source_currency])
    body_style(detail, 5)
    for row in range(5, detail.max_row + 1):
        detail.cell(row, 1).number_format = "@"
        detail.cell(row, 9).number_format = PCT
        detail.cell(row, 15).number_format = "0.000000"
    detail.freeze_panes = "A5"
    detail.auto_filter.ref = f"A4:T{detail.max_row}"
    fit_columns(detail)

    products = wb.create_sheet("商品明细")
    plabels = ["订单号", "销售", "订单行ID", "SKU", "商品类别", "数量", "首包角色", "折前金额(订单原币)", "折扣(订单原币)", "折后净额(订单原币)", "折扣来源", "订单原币"]
    title(products, "计佣商品与折扣明细", len(plabels), "仅列示计佣商品；VAT、运费、赠品、Sizing Kit、Dummy、VM、Brochure 等不计入。")
    header(products, 4, plabels)
    for line in lines:
        if line["line_kind"] != "original":
            continue
        d = json.loads(line["detail"] or "{}")
        for item in d.get("line_details", []):
            products.append([line["order_name"], line["staff_name"], item.get("line_id"), item.get("sku"), item.get("category"),
                             item.get("qty"), item.get("kit_role"), item.get("gross_usd"), item.get("discount_usd"), item.get("net_usd"), item.get("discount_source"), d.get("source_currency") or line["currency"]])
    body_style(products, 5)
    for row in range(5, products.max_row + 1):
        products.cell(row, 1).number_format = "@"
        products.cell(row, 4).number_format = "@"
    products.freeze_panes = "A5"
    products.auto_filter.ref = f"A4:L{products.max_row}"
    fit_columns(products)

    notes = wb.create_sheet("汇率与口径")
    nlabels = ["结算月", "销售", "源币种", "目标币种", "汇率", "100外币折合人民币(源)", "100外币折合人民币(目标)", "汇率日期", "来源"]
    title(notes, "汇率快照与计算口径", len(nlabels))
    header(notes, 4, nlabels)
    for b in batches:
        snapshot = json.loads(b["fx_snapshot"] or "{}")
        for value in snapshot.values():
            notes.append([b["period"], b["staff_name"], value.get("source"), value.get("target"), value.get("rate"),
                          value.get("source_cny_per_100"), value.get("target_cny_per_100"), value.get("rate_date"), value.get("source_name")])
    body_style(notes, 5)
    fit_columns(notes)
    start = notes.max_row + 3
    explanations = [
        "Methodology: 应计净额和商品佣金按订单原币保留；进入实际结算时再按订单原币→销售结算币种的期间汇率换算，不将 EUR、SGD 等原币误作 USD。",
        "Methodology: 首包计佣商品折后净额×新店比例＋新店签约费；Reorder 不计签约费。仅眼镜、戒指、夹片计入；首包 Reserved Frame 计入，Reorder 不计。",
        "Methodology: 商品行净额优先采用 CRM 行级折扣；只有整单没有行级分配时才按计佣商品折前金额占比分摊订单头折扣，不重复扣减。",
        "应计佣金不等待回款。实际结算以订单头的付款状态和最终回款日期为准。",
        "Methodology: 锁定前退款直接减少当期净佣金；已确认/锁定/支付后的退款关联原批次和原币种，从后续开放期间冲减，不足部分继续结转。",
        "每月仅纳入该月全额回款的合格订单，往月未结订单不滚入本月。",
        "Methodology: 首包签约费按退款后剩余商品佣金占调整前商品佣金的比例折算；该细分算法应在首月付款前结合真实退款案例复核。",
        "Source: 费率来自用户确认的销售佣金表；汇率来自批次生成时录入的上一月最后工作日人民币汇率中间价快照，具体来源与日期见上表。",
    ]
    for text in explanations:
        notes.merge_cells(start_row=start, start_column=1, end_row=start, end_column=len(nlabels))
        cell = notes.cell(start, 1, text)
        cell.font = Font(name="微软雅黑", size=10, color=GRAY, italic=True)
        cell.alignment = Alignment(wrap_text=True, vertical="top")
        notes.row_dimensions[start].height = 30
        start += 1

    for sheet in wb:
        sheet.sheet_properties.pageSetUpPr.fitToPage = True
    output = io.BytesIO()
    wb.save(output)
    suffix = period or f"batch-{batch_id}"
    return output.getvalue(), f"CRM佣金结算_{suffix}.xlsx"
