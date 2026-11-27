"""财务导向佣金计算、月度结算、退款冲减与汇率快照。"""
from __future__ import annotations

import json
import re
import time
from collections import defaultdict
from contextlib import closing
from datetime import datetime, timedelta, timezone
from typing import Any

from . import classifier, database, finance_db

CN_TZ = timezone(timedelta(hours=8))
PAID_FINANCIAL = {"paid", "refunded", "partially_refunded"}
REVIEWABLE_EXCEPTIONS = {"kit_review", "missing_paid_at", "unknown_sku"}
SETTLEMENT_POLICY_VERSION = 1
G2_STARTER = {"S200M1XNAH", "S200M1XNAZ", "S200M1XNBH", "S200M1XNBL"}
STARTER_CLIPS = {"S200P1XXAH", "S200P1XXAZ", "S200P1XXBH", "S200P1XXBL"}
STARTER_RINGS = {"B210M1AXXX", "B210M1DXXX"}
STARTER_BROCHURE = {"30510131", "30510134"}


def now_ms() -> int:
    return int(time.time() * 1000)


def month_of(ms: int | None) -> str | None:
    if not ms:
        return None
    return datetime.fromtimestamp(ms / 1000, CN_TZ).strftime("%Y-%m")


def date_of(ms: int | None) -> str | None:
    if not ms:
        return None
    return datetime.fromtimestamp(ms / 1000, CN_TZ).strftime("%Y-%m-%d")


def previous_period(period: str) -> str:
    year, month = map(int, period.split("-"))
    return f"{year - (month == 1):04d}-{12 if month == 1 else month - 1:02d}"


def money(value: float | int | None) -> float:
    return round(float(value or 0) + 1e-9, 2)


def _rule_for(rules: list[Any], staff_id: str, order_ms: int | None):
    order_date = date_of(order_ms) or "9999-12-31"
    candidates = [r for r in rules if r["staff_id"] == staff_id and r["effective_from"] <= order_date
                  and (not r["effective_to"] or r["effective_to"] >= order_date)]
    return sorted(candidates, key=lambda r: r["effective_from"], reverse=True)[0] if candidates else None


def _kit_type(lines: list[Any]) -> str:
    qty = defaultdict(float)
    for line in lines:
        qty[line["sku"] or ""] += line["qty"] or 0
    common = (
        all(qty[sku] == 1 for sku in G2_STARTER)
        and sum(qty[sku] for sku in STARTER_CLIPS) == 4
        and all(qty[sku] == 1 for sku in STARTER_CLIPS if qty[sku])
        and all(qty[sku] == 1 for sku in STARTER_RINGS)
        and qty["B210K1OXXX"] == 2 and qty["30510088"] == 1 and qty["30510054"] == 1
        and sum(qty[sku] for sku in STARTER_BROCHURE) == 1
    )
    allowed = G2_STARTER | STARTER_CLIPS | STARTER_RINGS | STARTER_BROCHURE | {
        "B210K1OXXX", "30510088", "30510054", "99990006", "99990003",
    }
    extras = {sku for sku in qty if sku not in allowed and qty[sku]}
    rf, gift = qty["99990006"], qty["99990003"]
    if common and not extras and rf == 6 and gift == 0:
        return "4+6"
    if common and not extras and rf == 11 and gift == 1:
        return "4+11+1"
    return "特殊首包"


def _payment_for(order) -> dict[str, Any]:
    financial = (order["financial_status"] or "").strip().lower()
    paid_at = order["paid_at"]
    if financial in PAID_FINANCIAL:
        if paid_at:
            return {"payment_status": "paid", "paid_at": paid_at, "paid_month": month_of(paid_at),
                    "payment_source": "order_paid_at", "exceptions": []}
        return {"payment_status": "review", "paid_at": None, "paid_month": None,
                "payment_source": "missing_paid_at",
                "exceptions": [{"code": "missing_paid_at", "message": "已付状态但缺 PaidTimeUTC，无法确定结算月"}]}
    status = "partial" if financial in {"partially_paid", "partial"} else "pending"
    return {"payment_status": status, "paid_at": paid_at, "paid_month": None,
            "payment_source": "order_status", "exceptions": []}


def order_line_amounts(line, currency: str) -> tuple[float | None, float | None]:
    if not currency:
        return None, None
    suffix = "usd" if currency == "USD" else "fcy"
    price, quantity = line[f"price_{suffix}"], line["qty"]
    gross = price * quantity if price is not None and quantity is not None else None
    return gross, line[f"discount_{suffix}"]


def _review_approved(reviews: dict, order_id: str, code: str) -> bool:
    return reviews.get((order_id, code)) == "approved" or reviews.get((order_id, "order")) == "approved"


def _locked_originals(conn) -> dict:
    result = {}
    rows = conn.execute(
        """SELECT sl.*,b.period,b.status AS batch_status,b.locked_at,b.confirmed_at,b.paid_at AS batch_paid_at
           FROM settlement_line sl JOIN settlement_batch b ON b.batch_id=sl.batch_id
           WHERE sl.line_kind='original' AND b.status IN ('confirmed','locked','paid')
           ORDER BY b.batch_id""").fetchall()
    for row in rows:
        result[(row["order_id"], row["staff_id"])] = row
    return result


def recalculate() -> dict[str, Any]:
    """重算开放应计数据；历史已确认/锁定/支付批次不被改写。"""
    database.init_db()
    conn = database.connect()
    started = time.time()
    with database._LOCK:
        finance_db.refresh_line_discounts(conn)
        exact, prefixes = classifier.load_rules(conn)
        orders = conn.execute("SELECT * FROM orders ORDER BY created_at,order_id").fetchall()
        lines_by_order = defaultdict(list)
        for line in conn.execute("SELECT * FROM order_lines ORDER BY order_id,line_id"):
            lines_by_order[line["order_id"]].append(line)
        staff = {r["staff_id"]: r for r in conn.execute("SELECT * FROM staff")}
        rules = conn.execute("SELECT * FROM staff_rule ORDER BY effective_from").fetchall()
        reviews = {(r["order_id"], r["review_type"]): r["decision"] for r in conn.execute("SELECT * FROM order_review")}
        refund_order_ids = {r["order_id"] for r in conn.execute(
            "SELECT DISTINCT order_id FROM refund_detail WHERE order_id IS NOT NULL")}
        aftersales_refunds = defaultdict(list)
        for refund in conn.execute(
                "SELECT * FROM after_sales WHERE refund_status='refunded' AND ABS(COALESCE(refund_amount,0))>0"):
            if refund["order_id"]:
                aftersales_refunds[refund["order_id"]].append(refund)
        first_by_customer = {}
        for order in orders:
            if order["order_type"] in {"test_order", "after_sales_order"} or not order["customer_id"] or (order["financial_status"] or "").lower() == "voided":
                continue
            first_by_customer.setdefault(order["customer_id"], order["order_id"])
        locked = _locked_originals(conn)
        now = now_ms()
        output = []
        order_context = {}
        counts = defaultdict(int)
        for order in orders:
            oid = order["order_id"]
            if order["order_type"] in {"test_order", "after_sales_order"} or (order["financial_status"] or "").lower() == "voided":
                counts["excluded_orders"] += 1
                continue
            lines = lines_by_order.get(oid, [])
            is_first = bool(order["customer_id"] and first_by_customer.get(order["customer_id"]) == oid)
            kind = "first" if is_first else "reorder"
            kit = _kit_type(lines) if is_first else ""
            currency = (order["currency"] or "").strip().upper()
            payment = _payment_for(order)
            common_exceptions = list(payment["exceptions"])
            if not order["customer_id"]:
                common_exceptions.append({"code": "missing_customer", "message": "订单缺客户，无法判断首包/Reorder"})
            if not currency:
                common_exceptions.append({"code": "missing_currency", "message": "订单缺币种，无法确定计佣金额"})
            allocated_lines = {line["line_id"] for line in lines if json.loads(line["discount_ids"] or "[]")}
            header_discount = order["discount_usd" if currency == "USD" else "discount_fcy"] or 0
            classified = []
            total_commission_gross = 0.0
            allocation_missing = False
            amount_missing = False
            for line in lines:
                c = classifier.classify_sku(line["sku"], exact, prefixes)
                commissionable = bool(c["commissionable"]) or (is_first and c["kit_role"] == "reserved_frame" and line["sku"] == "99990006")
                gross, discount = order_line_amounts(line, currency)
                if currency and line["line_id"] in allocated_lines:
                    allocation_missing |= discount is None or line["discount_source"] != "crm_line_allocation"
                if commissionable:
                    amount_missing |= bool(currency and gross is None)
                    total_commission_gross += max(0, gross or 0)
                classified.append((line, c, commissionable, gross or 0, discount))
            staff_groups = defaultdict(list)
            order_exceptions = list(common_exceptions)
            if kit == "特殊首包":
                order_exceptions.append({"code": "kit_review", "message": "首次订单不符合 4+6 或 4+11+1 固定配置"})
            if aftersales_refunds.get(oid) and oid not in refund_order_ids:
                order_exceptions.append({"code": "refund_unallocated", "message": "售后单已退款但缺 SKU 退款明细，需财务录入/复核冲减"})
            if allocation_missing:
                order_exceptions.append({"code": "discount_missing", "message": "订单行存在折扣关联但折扣金额尚未同步"})
            if amount_missing:
                order_exceptions.append({"code": "missing_line_amount", "message": "计佣商品缺订单原币单价或数量"})
            for line, c, commissionable, gross, line_discount in classified:
                if not c["matched"] and (line["qty"] or 0) > 0:
                    order_exceptions.append({"code": "unknown_sku", "message": f"未归类 SKU：{line['sku'] or '（空）'}"})
                if not commissionable:
                    continue
                sid = line["consultant_id"] or ""
                discount = line_discount or 0
                discount_source = "CRM 行级折扣" if line["line_id"] in allocated_lines else "无折扣"
                if line["line_id"] in allocated_lines and line_discount is None:
                    discount_source = "缺少 CRM 行级折扣"
                if not allocated_lines and header_discount and total_commission_gross > 0 and gross > 0:
                    discount = header_discount * gross / total_commission_gross
                    discount_source = "订单头折扣按计佣商品金额分摊"
                net = max(0, gross - discount)
                staff_groups[sid].append({
                    "line_id": line["line_id"], "sku": line["sku"], "title": line["title"], "qty": line["qty"] or 0,
                    "category": c["category"], "kit_role": c["kit_role"], "currency": currency, "gross_usd": round(gross, 6),
                    "discount_usd": round(discount, 6), "net_usd": round(net, 6), "discount_source": discount_source,
                    "matched": bool(c["matched"]),
                })
            if not staff_groups:
                staff_groups[""] = []
            for sid, items in staff_groups.items():
                exceptions = list(order_exceptions)
                rule = _rule_for(rules, sid, order["created_at"]) if sid else None
                if not sid and any(x["net_usd"] or x["gross_usd"] for x in items):
                    exceptions.append({"code": "missing_staff", "message": "计佣商品行缺销售顾问"})
                if sid and not rule:
                    exceptions.append({"code": "missing_rate", "message": "销售未配置订单日期适用的佣金规则"})
                if not items:
                    exceptions.append({"code": "no_commissionable", "message": "无计佣主品"})
                gross = sum(x["gross_usd"] for x in items)
                discount = sum(x["discount_usd"] for x in items)
                net_base = sum(x["net_usd"] for x in items)
                rate = (rule["starter_rate"] if is_first else rule["reorder_rate"]) if rule else None
                pre_commission = net_base * (rate or 0)
                fee = (rule["signing_fee"] or 0) if is_first and rule else 0
                fee_currency = rule["signing_fee_currency"] if rule else None
                settlement_currency = rule["settlement_currency"] if rule else None
                staff_name = staff.get(sid, {"name": rule["staff_name"] if rule else ""})["name"] if sid else ""
                blocking = []
                for exc in exceptions:
                    if exc["code"] in {"missing_staff", "missing_rate", "missing_customer", "no_commissionable",
                                       "discount_missing", "missing_currency", "missing_line_amount"}:
                        blocking.append(exc)
                    elif not _review_approved(reviews, oid, exc["code"]):
                        blocking.append(exc)
                eligible = int(payment["payment_status"] == "paid" and bool(payment["paid_month"]) and not blocking and (pre_commission > 0 or fee > 0))
                visible_exceptions = [exc for exc in exceptions if not (
                    exc["code"] in REVIEWABLE_EXCEPTIONS and _review_approved(reviews, oid, exc["code"]))]
                row = (oid, sid, staff_name, order["customer_id"], order["name"], order["created_at"], kind, kit,
                       int(kit == "特殊首包"), currency or None, round(gross, 6), round(discount, 6), round(net_base, 6),
                       round(pre_commission, 6), 0, round(pre_commission, 6), rate, fee, fee_currency, settlement_currency,
                       payment["payment_status"], payment["paid_at"], payment["paid_month"], payment["payment_source"],
                       eligible, json.dumps(visible_exceptions, ensure_ascii=False), json.dumps(items, ensure_ascii=False), now)
                output.append(row)
                order_context[(oid, sid)] = {"items": items, "net_base": net_base, "pre_commission": pre_commission,
                                             "rate": rate or 0, "kind": kind, "locked": locked.get((oid, sid))}
                counts["orders"] += 1
                counts["eligible"] += eligible
                counts["exceptions"] += bool(blocking)
        conn.execute("DELETE FROM commission_order")
        conn.executemany(
            """INSERT INTO commission_order(order_id,staff_id,staff_name,customer_id,order_name,order_date,order_kind,kit_type,
               kit_review_required,currency,gross_base_usd,discount_usd,net_base_usd,pre_refund_commission_usd,
               refund_before_usd,commission_usd,rate,signing_fee,signing_fee_currency,settlement_currency,payment_status,
               paid_at,paid_month,payment_source,eligible,exceptions,line_details,calculated_at)
               VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", output)
        _apply_refunds(conn, order_context, reviews)
        conn.commit()
    summary = {"ok": True, "order_staff_rows": len(output), "eligible_rows": counts["eligible"],
               "exception_rows": counts["exceptions"], "elapsed_seconds": round(time.time() - started, 2)}
    conn.close()
    return summary


def _refund_events(conn) -> list[dict[str, Any]]:
    rows = conn.execute(
        """SELECT rd.*,cn.created_at AS cn_created_at,cn.status AS cn_status
           FROM refund_detail rd LEFT JOIN credit_note cn ON cn.credit_note_id=rd.credit_note_id
           ORDER BY COALESCE(cn.created_at,rd.created_at),rd.refund_id""").fetchall()
    return [dict(r) for r in rows]


def _apply_refunds(conn, contexts: dict, reviews: dict) -> None:
    """锁定前冲减当前应计；锁定后生成原币负向调整并保留跨月余额。"""
    by_order_staff = defaultdict(lambda: defaultdict(float))
    event_meta = {}
    unallocated = []
    for refund in _refund_events(conn):
        oid = refund["order_id"]
        if not oid or (refund["cn_status"] or "active") not in {"active", "option_active"}:
            continue
        matched = False
        matches = []
        total_original_qty = 0.0
        for (ctx_oid, sid), ctx in contexts.items():
            if ctx_oid != oid:
                continue
            for item in ctx["items"]:
                if item["sku"] == refund["sku"] and item["qty"]:
                    matches.append((sid, item))
                    total_original_qty += item["qty"]
        if total_original_qty > 0 and (refund["qty"] or 0) > 0:
            refund_qty = min(abs(refund["qty"]), total_original_qty)
            for sid, item in matches:
                # 同一 SKU 多行/多销售时按原数量分摊，不能对每一行重复计一次退款。
                allocated_qty = refund_qty * item["qty"] / total_original_qty
                unit_net = item["net_usd"] / item["qty"]
                refund_base = abs(allocated_qty * unit_net)
                if refund_base <= 0:
                    continue
                commission_refund = refund_base * contexts[(oid, sid)]["rate"]
                event_at = refund["cn_created_at"] or refund["created_at"] or now_ms()
                key = refund["credit_note_id"] or refund["refund_id"]
                by_order_staff[(oid, sid)][key] += commission_refund
                event_meta[(oid, sid, key)] = {"event_at": event_at, "refund_id": refund["refund_id"]}
                matched = True
        original_skus = {r[0] for r in conn.execute("SELECT sku FROM order_lines WHERE order_id=?", (oid,))}
        if not matched and refund["sku"] not in {None, "", "SHIPPING"} and refund["sku"] not in original_skus:
            unallocated.append(refund)
    # 当前应计：未被历史批次覆盖的退款直接净额冲减。
    for (oid, sid), events in by_order_staff.items():
        ctx = contexts[(oid, sid)]
        locked = ctx["locked"]
        unlocked_refund = 0.0
        for key, value in events.items():
            event_at = event_meta[(oid, sid, key)]["event_at"]
            lock_time = locked["locked_at"] or locked["confirmed_at"] if locked else None
            if not locked or not lock_time or event_at <= lock_time:
                unlocked_refund += value
        unlocked_refund = min(unlocked_refund, ctx["pre_commission"])
        new_commission = max(0, ctx["pre_commission"] - unlocked_refund)
        conn.execute("UPDATE commission_order SET refund_before_usd=?,commission_usd=? WHERE order_id=? AND staff_id=?",
                     (round(unlocked_refund, 6), round(new_commission, 6), oid, sid))
        ctx["commission"] = new_commission
    # 历史批次：按原结算币种和原订单比例冲减，不用新汇率改写历史本金。
    for (oid, sid), events in by_order_staff.items():
        locked = contexts[(oid, sid)]["locked"]
        if not locked or not locked["commission_usd"]:
            continue
        lock_time = locked["locked_at"] or locked["confirmed_at"]
        for key, value in events.items():
            meta = event_meta[(oid, sid, key)]
            if not lock_time or meta["event_at"] <= lock_time:
                continue
            ratio = min(1, value / locked["commission_usd"]) if locked["commission_usd"] else 0
            amount = money(abs(locked["amount"]) * ratio)
            if amount <= 0:
                continue
            adjustment_key = f"{key}:{oid}:{sid}"
            allocated = conn.execute("SELECT COALESCE(SUM(amount),0) s FROM settlement_allocation WHERE adjustment_id IN "
                                     "(SELECT adjustment_id FROM refund_adjustment WHERE refund_key=?)",
                                     (adjustment_key,)).fetchone()["s"]
            existing = conn.execute("SELECT adjustment_id FROM refund_adjustment WHERE refund_key=?", (adjustment_key,)).fetchone()
            values = (locked["currency"], locked["batch_id"], locked["line_id"], amount,
                      max(0, amount - allocated), meta["event_at"], month_of(meta["event_at"]),
                      "退款按原结算批次比例冲减", "closed" if amount - allocated <= .001 else "open", now_ms())
            if existing:
                conn.execute("UPDATE refund_adjustment SET currency=?,original_batch_id=?,original_line_id=?,amount=?,"
                             "remaining_amount=?,event_at=?,event_month=?,reason=?,status=?,created_at=? WHERE adjustment_id=?",
                             values + (existing["adjustment_id"],))
            else:
                conn.execute(
                    """INSERT INTO refund_adjustment(refund_key,order_id,staff_id,staff_name,currency,original_batch_id,
                       original_line_id,amount,remaining_amount,event_at,event_month,reason,status,created_at)
                       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                    (adjustment_key, oid, sid, conn.execute(
                        "SELECT staff_name FROM commission_order WHERE order_id=? AND staff_id=?", (oid, sid)).fetchone()[0],
                     *values))
    for refund in unallocated:
        oid = refund["order_id"]
        rows = conn.execute("SELECT staff_id FROM commission_order WHERE order_id=?", (oid,)).fetchall()
        for row in rows:
            current = conn.execute("SELECT exceptions FROM commission_order WHERE order_id=? AND staff_id=?",
                                   (oid, row["staff_id"])).fetchone()
            exceptions = json.loads(current["exceptions"] or "[]") if current else []
            exceptions.append({"code": "refund_unallocated", "message": f"退款 SKU {refund['sku']} 未能分配到原订单计佣行"})
            conn.execute("UPDATE commission_order SET exceptions=?,eligible=0 WHERE order_id=? AND staff_id=?",
                         (json.dumps(exceptions, ensure_ascii=False), oid, row["staff_id"]))


def _quote(conn, period: str, currency: str):
    return conn.execute("SELECT * FROM fx_rate WHERE period=? AND currency=?", (period, currency.upper())).fetchone()


def convert(conn, period: str, amount: float, source: str, target: str) -> tuple[float, dict]:
    if amount == 0:
        return 0.0, {}
    source, target = source.upper(), target.upper()
    if source == target:
        return money(amount), {"source": source, "target": target, "rate": 1, "rate_date": None, "source_name": "同币种"}
    source_quote, target_quote = _quote(conn, period, source), _quote(conn, period, target)
    if not source_quote or not target_quote:
        missing = [c for c, q in ((source, source_quote), (target, target_quote)) if not q]
        raise ValueError(f"{period} 缺少中国银行中间价：{', '.join(missing)}")
    rate = source_quote["cny_per_100"] / target_quote["cny_per_100"]
    return money(amount * rate), {
        "source": source, "target": target, "rate": rate,
        "source_cny_per_100": source_quote["cny_per_100"], "target_cny_per_100": target_quote["cny_per_100"],
        "rate_date": target_quote["rate_date"], "source_name": target_quote["source"],
    }


def generate_settlements(period: str, operator: str = "财务") -> dict[str, Any]:
    if not re.fullmatch(r"\d{4}-(0[1-9]|1[0-2])", period or ""):
        raise ValueError("结算月份格式应为 YYYY-MM")
    recalculate()
    conn = database.connect()
    created, skipped = [], []
    with database._LOCK:
        rows = conn.execute(
            """SELECT * FROM commission_order WHERE eligible=1 AND paid_month=? AND staff_id!=''
               AND NOT EXISTS (SELECT 1 FROM settlement_line sl JOIN settlement_batch b ON b.batch_id=sl.batch_id
                   WHERE sl.order_id=commission_order.order_id AND sl.staff_id=commission_order.staff_id
                   AND sl.line_kind='original' AND b.status!='draft')
               ORDER BY staff_id,paid_month,order_date,order_id""", (period,)).fetchall()
        by_staff = defaultdict(list)
        for row in rows:
            by_staff[row["staff_id"]].append(row)
        adjustment_staff = {r["staff_id"] for r in conn.execute(
            "SELECT DISTINCT staff_id FROM refund_adjustment WHERE status='open' AND event_month<=?", (period,))}
        for sid in adjustment_staff:
            by_staff.setdefault(sid, [])
        # 草稿必须反映最新应计资格；已没有订单或开放调整的旧草稿不能残留为可付款批次。
        stale = conn.execute("SELECT batch_id,staff_id FROM settlement_batch WHERE period=? AND status='draft'", (period,)).fetchall()
        for old in stale:
            if old["staff_id"] not in by_staff:
                conn.execute("DELETE FROM settlement_line WHERE batch_id=?", (old["batch_id"],))
                conn.execute("DELETE FROM settlement_batch WHERE batch_id=?", (old["batch_id"],))
        for sid, items in by_staff.items():
            existing = conn.execute("SELECT * FROM settlement_batch WHERE period=? AND staff_id=?", (period, sid)).fetchone()
            if existing and existing["status"] != "draft":
                skipped.append(existing["batch_id"])
                continue
            if existing:
                conn.execute("DELETE FROM settlement_line WHERE batch_id=?", (existing["batch_id"],))
                batch_id = existing["batch_id"]
            else:
                first = items[0] if items else None
                staff_name = first["staff_name"] if first else (conn.execute(
                    "SELECT staff_name FROM refund_adjustment WHERE staff_id=? ORDER BY adjustment_id DESC LIMIT 1", (sid,)).fetchone() or [sid])[0]
                currency = first["settlement_currency"] if first else (conn.execute(
                    "SELECT currency FROM refund_adjustment WHERE staff_id=? ORDER BY adjustment_id DESC LIMIT 1", (sid,)).fetchone() or ["USD"])[0]
                cur = conn.execute(
                    "INSERT INTO settlement_batch(period,staff_id,staff_name,currency,status,created_by,created_at) VALUES(?,?,?,?, 'draft',?,?)",
                    (period, sid, staff_name, currency, operator, now_ms()))
                batch_id = cur.lastrowid
                created.append(batch_id)
            batch = conn.execute("SELECT * FROM settlement_batch WHERE batch_id=?", (batch_id,)).fetchone()
            currency = batch["currency"]
            original_total = 0.0
            fx_snapshots = {}
            for item in items:
                source_currency = item["currency"] or "USD"
                product_amount, fx1 = convert(conn, period, item["commission_usd"], source_currency, currency)
                ratio = (item["commission_usd"] / item["pre_refund_commission_usd"]
                         if item["pre_refund_commission_usd"] else (0 if item["refund_before_usd"] else 1))
                fee_due = (item["signing_fee"] or 0) * max(0, min(1, ratio))
                fee_amount, fx2 = convert(conn, period, fee_due, item["signing_fee_currency"] or currency, currency)
                amount = money(product_amount + fee_amount)
                original_total = money(original_total + amount)
                if fx1:
                    fx_snapshots[f"{source_currency}-{currency}"] = fx1
                if fx2:
                    fx_snapshots[f"{item['signing_fee_currency']}-{currency}"] = fx2
                detail = {"policy_version": SETTLEMENT_POLICY_VERSION,
                          "product_amount": round(product_amount, 2), "signing_fee_due": money(fee_due),
                          "signing_fee_before_refund": item["signing_fee"] or 0,
                          "signing_fee_amount": round(fee_amount, 2), "pre_refund_commission_usd": item["pre_refund_commission_usd"],
                          "refund_before_usd": item["refund_before_usd"], "payment_source": item["payment_source"],
                          "order_kind": item["order_kind"], "kit_type": item["kit_type"], "source_currency": source_currency,
                          "signing_fee_currency": item["signing_fee_currency"],
                          "line_details": json.loads(item["line_details"] or "[]")}
                conn.execute(
                    """INSERT INTO settlement_line(batch_id,order_id,staff_id,line_kind,order_name,order_date,paid_month,
                       net_base_usd,rate,commission_usd,signing_fee,amount,currency,detail,created_at)
                       VALUES(?,?,?,'original',?,?,?,?,?,?,?,?,?,?,?)""",
                    (batch_id, item["order_id"], sid, item["order_name"], item["order_date"], item["paid_month"],
                     item["net_base_usd"], item["rate"], item["commission_usd"], fee_due, amount, currency,
                     json.dumps(detail, ensure_ascii=False), now_ms()))
            remaining_to_offset = original_total
            consumed_total = 0.0
            adjustments = conn.execute(
                "SELECT * FROM refund_adjustment WHERE staff_id=? AND status='open' AND event_month<=? ORDER BY event_at,adjustment_id",
                (sid, period)).fetchall()
            for adj in adjustments:
                allocated = min(adj["remaining_amount"], max(0, remaining_to_offset))
                pending = money(adj["remaining_amount"] - allocated)
                if allocated > 0:
                    consumed_total = money(consumed_total + allocated)
                    remaining_to_offset = money(remaining_to_offset - allocated)
                    conn.execute(
                        """INSERT INTO settlement_line(batch_id,order_id,staff_id,line_kind,order_name,amount,currency,
                           source_batch_id,detail,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)""",
                        (batch_id, adj["order_id"], sid, f"refund:{adj['adjustment_id']}", f"退款冲减 · 原批次 #{adj['original_batch_id']}", -allocated,
                         currency, adj["original_batch_id"], json.dumps({"adjustment_id": adj["adjustment_id"],
                         "refund_key": adj["refund_key"], "reason": adj["reason"]}, ensure_ascii=False), now_ms()))
            pending_offset = money(sum(a["remaining_amount"] for a in adjustments) - consumed_total)
            payable = money(max(0, original_total - consumed_total))
            conn.execute(
                """UPDATE settlement_batch SET original_amount=?,adjustment_amount=?,payable_amount=?,pending_offset=?,
                   fx_snapshot=?,created_by=?,created_at=? WHERE batch_id=?""",
                (original_total, -consumed_total, payable, pending_offset, json.dumps(fx_snapshots, ensure_ascii=False),
                 operator, now_ms(), batch_id))
        conn.commit()
    result = {"ok": True, "period": period, "created_batch_ids": created, "skipped_batch_ids": skipped,
              "batch_count": len(by_staff)}
    conn.close()
    return result


def batch_action(batch_id: int, action: str, operator: str = "财务", payment_ref: str = "") -> dict[str, Any]:
    transitions = {"confirm": ("draft", "confirmed"), "lock": ("confirmed", "locked"), "pay": ("locked", "paid")}
    if action not in transitions:
        raise ValueError("不支持的批次操作")
    if action == "pay" and not payment_ref.strip():
        raise ValueError("登记支付必须填写支付编号")
    expected, target = transitions[action]
    with database._LOCK, closing(database.connect()) as conn:
        batch = conn.execute("SELECT * FROM settlement_batch WHERE batch_id=?", (batch_id,)).fetchone()
        if not batch:
            raise ValueError("结算批次不存在")
        if batch["status"] != expected:
            raise ValueError(f"仅 {expected} 状态可执行 {action}，当前为 {batch['status']}")
        if action == "confirm":
            originals = conn.execute(
                """SELECT l.*, c.eligible, c.paid_month AS current_paid_month, c.currency AS current_currency,
                          c.net_base_usd AS current_base, c.commission_usd AS current_commission,
                          c.signing_fee AS current_signing_fee, c.signing_fee_currency AS current_fee_currency
                   FROM settlement_line l LEFT JOIN commission_order c
                     ON c.order_id=l.order_id AND c.staff_id=l.staff_id
                   WHERE l.batch_id=? AND l.line_kind='original'""", (batch_id,))
            for line in originals:
                detail = json.loads(line["detail"] or "{}")
                if line["paid_month"] != batch["period"] or detail.get("policy_version") != SETTLEMENT_POLICY_VERSION:
                    raise ValueError("草稿仍使用旧结算口径，请重新生成本月草稿后再确认")
                if (not line["eligible"] or line["current_paid_month"] != batch["period"]
                        or line["current_currency"] != detail.get("source_currency")
                        or line["current_base"] != line["net_base_usd"]
                        or line["current_commission"] != line["commission_usd"]
                        or line["current_signing_fee"] != detail.get("signing_fee_before_refund")
                        or line["current_fee_currency"] != detail.get("signing_fee_currency")):
                    raise ValueError("草稿订单的回款资格或佣金已变更，请重新生成本月草稿后再确认")
        ts = now_ms()
        if action == "lock":
            lines = conn.execute("SELECT * FROM settlement_line WHERE batch_id=? AND line_kind LIKE 'refund%'", (batch_id,)).fetchall()
            for line in lines:
                detail = json.loads(line["detail"] or "{}")
                adjustment_id = detail.get("adjustment_id")
                amount = abs(line["amount"])
                adj = conn.execute("SELECT * FROM refund_adjustment WHERE adjustment_id=?", (adjustment_id,)).fetchone()
                if not adj or adj["remaining_amount"] + .001 < amount:
                    raise ValueError("退款余额已变化，请重新生成本月草稿后再锁定")
                conn.execute("INSERT INTO settlement_allocation(adjustment_id,batch_id,amount,created_at) VALUES(?,?,?,?)",
                             (adjustment_id, batch_id, amount, ts))
                remaining = money(adj["remaining_amount"] - amount)
                conn.execute("UPDATE refund_adjustment SET remaining_amount=?,status=? WHERE adjustment_id=?",
                             (remaining, "closed" if remaining <= .001 else "open", adjustment_id))
            column = "locked_at"
        elif action == "confirm":
            column = "confirmed_at"
        else:
            column = "paid_at"
        conn.execute(f"UPDATE settlement_batch SET status=?,{column}=?,payment_ref=? WHERE batch_id=?",
                     (target, ts, payment_ref or batch["payment_ref"], batch_id))
        finance_db.audit(conn, "settlement_batch", batch_id, action, {"status": batch["status"]},
                         {"status": target, "payment_ref": payment_ref}, operator)
        conn.commit()
    return {"ok": True, "batch_id": batch_id, "status": target}


def dashboard(period: str) -> dict[str, Any]:
    conn = database.connect()
    rows = conn.execute(
        """SELECT staff_id,staff_name,settlement_currency,
           SUM(CASE WHEN eligible=1 AND paid_month=? THEN 1 ELSE 0 END) eligible_orders,
           SUM(CASE WHEN payment_status!='paid' THEN commission_usd ELSE 0 END) awaiting_usd,
           SUM(CASE WHEN eligible=1 AND paid_month=? THEN commission_usd ELSE 0 END) eligible_usd,
           SUM(CASE WHEN eligible=0 AND exceptions NOT IN ('[]','') THEN 1 ELSE 0 END) exception_orders
           FROM commission_order WHERE staff_id!='' GROUP BY staff_id,staff_name,settlement_currency
           ORDER BY staff_name""", (period, period)).fetchall()
    totals = conn.execute(
        """SELECT COUNT(DISTINCT order_id) orders,SUM(CASE WHEN eligible=1 AND paid_month=? THEN 1 ELSE 0 END) eligible,
           SUM(CASE WHEN payment_status!='paid' THEN 1 ELSE 0 END) awaiting,
           SUM(CASE WHEN eligible=0 AND exceptions NOT IN ('[]','') THEN 1 ELSE 0 END) exceptions
           FROM commission_order""", (period,)).fetchone()
    pending = conn.execute("SELECT currency,SUM(remaining_amount) amount FROM refund_adjustment WHERE status='open' GROUP BY currency").fetchall()
    batches = conn.execute("SELECT * FROM settlement_batch WHERE period=? ORDER BY staff_name", (period,)).fetchall()
    conn.close()
    return {"period": period, "totals": dict(totals), "by_staff": [dict(r) for r in rows],
            "pending_offsets": [dict(r) for r in pending], "batches": [dict(r) for r in batches]}


def save_fx(period: str, currency: str, cny_per_100: float, rate_date: str,
            source: str = "中国银行外汇牌价中间价", operator: str = "财务") -> dict[str, Any]:
    if not re.fullmatch(r"\d{4}-(0[1-9]|1[0-2])", period or ""):
        raise ValueError("适用结算月格式应为 YYYY-MM")
    if not rate_date or rate_date[:7] != previous_period(period):
        raise ValueError(f"汇率日期应位于上一月份 {previous_period(period)}")
    if cny_per_100 <= 0:
        raise ValueError("100 外币折合人民币必须大于 0")
    currency = currency.upper().strip()
    if not re.fullmatch(r"[A-Z]{3}", currency):
        raise ValueError("币种应为三位代码")
    conn = database.connect()
    with database._LOCK:
        old = _quote(conn, period, currency)
        conn.execute(
            "INSERT INTO fx_rate(period,currency,cny_per_100,rate_date,source,updated_at) VALUES(?,?,?,?,?,?) "
            "ON CONFLICT(period,currency) DO UPDATE SET cny_per_100=excluded.cny_per_100,"
            "rate_date=excluded.rate_date,source=excluded.source,updated_at=excluded.updated_at",
            (period, currency, cny_per_100, rate_date, source, now_ms()))
        finance_db.audit(conn, "fx_rate", f"{period}:{currency}", "save", dict(old) if old else None,
                         {"cny_per_100": cny_per_100, "rate_date": rate_date, "source": source}, operator)
        conn.commit()
    conn.close()
    return {"ok": True}


def save_staff_rule(body: dict[str, Any], operator: str = "财务") -> dict[str, Any]:
    required = ["staff_id", "staff_name", "effective_from", "settlement_currency"]
    if any(not body.get(k) for k in required):
        raise ValueError("销售、姓名、生效日期和结算币种不能为空")
    starter, reorder = float(body.get("starter_rate", 0)), float(body.get("reorder_rate", 0))
    if not (0 <= starter <= 1 and 0 <= reorder <= 1):
        raise ValueError("佣金比例应在 0 到 1 之间")
    conn = database.connect()
    with database._LOCK:
        old = conn.execute("SELECT * FROM staff_rule WHERE staff_id=? AND effective_from=?",
                           (body["staff_id"], body["effective_from"])).fetchone()
        conn.execute(
            """INSERT INTO staff_rule(staff_id,staff_name,effective_from,effective_to,starter_rate,reorder_rate,
               signing_fee,signing_fee_currency,settlement_currency,note,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)
               ON CONFLICT(staff_id,effective_from) DO UPDATE SET staff_name=excluded.staff_name,effective_to=excluded.effective_to,
               starter_rate=excluded.starter_rate,reorder_rate=excluded.reorder_rate,signing_fee=excluded.signing_fee,
               signing_fee_currency=excluded.signing_fee_currency,settlement_currency=excluded.settlement_currency,
               note=excluded.note,created_at=excluded.created_at""",
            (body["staff_id"], body["staff_name"], body["effective_from"], body.get("effective_to"),
             starter, reorder, float(body.get("signing_fee", 0)), body.get("signing_fee_currency", "EUR"),
             body["settlement_currency"].upper(), body.get("note", ""), now_ms()))
        finance_db.audit(conn, "staff_rule", f"{body['staff_id']}:{body['effective_from']}", "save",
                         dict(old) if old else None, body, operator, body.get("reason", ""))
        conn.commit()
    conn.close()
    recalculate()
    return {"ok": True}


def review_order(order_id: str, review_type: str, decision: str, note: str,
                 operator: str = "财务") -> dict[str, Any]:
    if decision not in {"approved", "rejected"}:
        raise ValueError("复核结论仅支持 approved / rejected")
    if not note.strip():
        raise ValueError("复核备注必填")
    conn = database.connect()
    with database._LOCK:
        old = conn.execute("SELECT * FROM order_review WHERE order_id=? AND review_type=?", (order_id, review_type)).fetchone()
        conn.execute(
            "INSERT INTO order_review(order_id,review_type,decision,note,reviewed_by,reviewed_at) VALUES(?,?,?,?,?,?) "
            "ON CONFLICT(order_id,review_type) DO UPDATE SET decision=excluded.decision,note=excluded.note,"
            "reviewed_by=excluded.reviewed_by,reviewed_at=excluded.reviewed_at",
            (order_id, review_type, decision, note, operator, now_ms()))
        finance_db.audit(conn, "order", order_id, f"review:{review_type}", dict(old) if old else None,
                         {"decision": decision, "note": note}, operator, note)
        conn.commit()
    conn.close()
    recalculate()
    return {"ok": True}


def add_manual_adjustment(order_id: str, staff_id: str, amount: float, reason: str,
                          event_month: str, operator: str = "财务") -> dict[str, Any]:
    if amount <= 0 or not reason.strip():
        raise ValueError("冲减金额必须大于 0，且必须填写原因")
    if not re.fullmatch(r"\d{4}-(0[1-9]|1[0-2])", event_month or ""):
        raise ValueError("退款发生月格式应为 YYYY-MM")
    conn = database.connect()
    with database._LOCK:
        original = conn.execute(
            """SELECT sl.*,b.currency,b.status FROM settlement_line sl JOIN settlement_batch b ON b.batch_id=sl.batch_id
               WHERE sl.order_id=? AND sl.staff_id=? AND sl.line_kind='original' AND b.status IN ('confirmed','locked','paid')
               ORDER BY b.batch_id DESC LIMIT 1""", (order_id, staff_id)).fetchone()
        if original:
            currency = original["currency"]
        else:
            current = conn.execute("SELECT settlement_currency,staff_name FROM commission_order WHERE order_id=? AND staff_id=?",
                                   (order_id, staff_id)).fetchone()
            if not current or not current["settlement_currency"]:
                raise ValueError("订单销售尚未配置结算币种")
            currency = current["settlement_currency"]
        key = f"manual:{order_id}:{staff_id}:{now_ms()}"
        staff_name = conn.execute("SELECT staff_name FROM commission_order WHERE order_id=? AND staff_id=?",
                                  (order_id, staff_id)).fetchone()
        cur = conn.execute(
            """INSERT INTO refund_adjustment(refund_key,order_id,staff_id,staff_name,currency,original_batch_id,
               original_line_id,amount,remaining_amount,event_at,event_month,reason,status,created_at)
               VALUES(?,?,?,?,?,?,?,?,?,?,?,?, 'open',?)""",
            (key, order_id, staff_id, staff_name[0] if staff_name else staff_id, currency,
             original["batch_id"] if original else None, original["line_id"] if original else None,
             money(amount), money(amount), now_ms(), event_month, f"人工退款/调整：{reason.strip()}", now_ms()))
        finance_db.audit(conn, "refund_adjustment", cur.lastrowid, "manual_create", None,
                         {"order_id": order_id, "staff_id": staff_id, "amount": amount, "currency": currency,
                          "event_month": event_month}, operator, reason)
        conn.commit()
        adjustment_id = cur.lastrowid
    conn.close()
    return {"ok": True, "adjustment_id": adjustment_id}


def settlement_detail(batch_id: int) -> dict[str, Any]:
    conn = database.connect()
    batch = conn.execute("SELECT * FROM settlement_batch WHERE batch_id=?", (batch_id,)).fetchone()
    if not batch:
        conn.close()
        raise ValueError("结算批次不存在")
    lines = conn.execute("SELECT * FROM settlement_line WHERE batch_id=? ORDER BY line_kind,order_date,order_id",
                         (batch_id,)).fetchall()
    audit = conn.execute("SELECT * FROM finance_audit WHERE entity_type='settlement_batch' AND entity_id=? ORDER BY audit_id",
                         (str(batch_id),)).fetchall()
    allocations = conn.execute("SELECT * FROM settlement_allocation WHERE batch_id=? ORDER BY allocation_id", (batch_id,)).fetchall()
    conn.close()
    return {"batch": dict(batch), "lines": [dict(r) for r in lines], "audit": [dict(r) for r in audit],
            "allocations": [dict(r) for r in allocations]}
