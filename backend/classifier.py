"""SKU 判型：精确 + 前缀规则、首包套装分型、未知 SKU 识别。规则可在管理台维护。"""
from __future__ import annotations

from . import database

UNKNOWN = {"category": "未归类", "commissionable": False, "kit_role": "unknown",
           "note": "主数据中无此 SKU，进异常队列人工归类"}


def load_rules(conn) -> tuple[dict[str, dict], list[tuple[str, dict]]]:
    exact: dict[str, dict] = {}
    prefixes: list[tuple[str, dict]] = []
    for row in conn.execute("SELECT * FROM sku_rule"):
        item = {"category": row["category"], "commissionable": bool(row["commissionable"]),
                "kit_role": row["kit_role"], "note": row["note"]}
        if row["match_type"] == "exact":
            exact[row["sku_key"]] = item
        else:
            prefixes.append((row["sku_key"].removeprefix("prefix:"), item))
    prefixes.sort(key=lambda x: len(x[0]), reverse=True)  # 最长前缀优先
    return exact, prefixes


def classify_sku(sku: str | None, exact: dict, prefixes: list) -> dict:
    if not sku:
        return {**UNKNOWN, "sku": "", "matched": None}
    sku = str(sku).strip()
    if sku in exact:
        return {**exact[sku], "sku": sku, "matched": sku}
    for prefix, item in prefixes:
        if sku.startswith(prefix):
            return {**item, "sku": sku, "matched": f"prefix:{prefix}"}
    return {**UNKNOWN, "sku": sku, "matched": None}


def detect_kit(lines: list[dict], exact: dict) -> dict:
    """按订单内 Reserved Frame / Gift 数量还原套装分型（4+6 / 4+11+1）。"""
    reserved = 0.0
    gift = 0.0
    for ln in lines:
        sku = ln.get("sku") or ""
        qty = ln.get("qty") or 0
        rule = exact.get(sku)
        role = rule["kit_role"] if rule else None
        if role == "reserved_frame":
            reserved += qty
        elif role == "gift":
            gift += qty
    kit_type = ""
    if reserved == 6:
        kit_type = "4+6 套装"
    elif reserved == 11 and gift >= 1:
        kit_type = "4+11+1 套装"
    elif reserved > 0 or gift > 0:
        kit_type = f"含备用框/赠品（reserved={reserved:g},gift={gift:g}）"
    return {"kit_type": kit_type, "reserved_qty": reserved, "gift_qty": gift}
