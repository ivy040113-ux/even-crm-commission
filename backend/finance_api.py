from __future__ import annotations

import json
import threading
from datetime import datetime, timezone

from . import database, finance, finance_db, sync

SYNC_STATE = {"running": False, "last_result": None, "error": None, "started_at": None, "finished_at": None}
SYNC_LOCK = threading.Lock()
PI_STATUS = {"option_b5a984e0a86": "Paid", "option_5c8aca05eca": "Partial", "option_f6930531932": "Cancelled"}


def rows(cursor):
    return [dict(r) for r in cursor.fetchall()]


def page_data(items, page, size):
    start = (page - 1) * size
    return {"items": items[start:start + size], "total": len(items), "page": page, "size": size}


def after_sales_dict(row):
    item = dict(row)
    item["after_sales_id"] = item.get("aftersales_id")
    raw = json.loads(item.get("raw") or "{}")
    item["description"] = raw.get("description") or raw.get("remark")
    return item


def get(path, q):
    conn = database.connect()
    try:
        return _get(conn, path, q)
    finally:
        conn.close()


def _get(conn, path, q):
    if path == "/api/finance/meta":
        periods = [r[0] for r in conn.execute("SELECT DISTINCT paid_month FROM commission_order WHERE paid_month IS NOT NULL ORDER BY 1 DESC")]
        return {"periods": periods, "staff": rows(conn.execute("SELECT staff_id,name FROM staff ORDER BY name")),
                "sync": SYNC_STATE, "last_sync": rows(conn.execute("SELECT object,finished_at,pulled,status,message FROM sync_log ORDER BY id DESC LIMIT 20"))}
    if path == "/api/finance/overview":
        period = q.get("period") or datetime.now(timezone.utc).strftime("%Y-%m")
        accrued_orders = conn.execute("SELECT COUNT(*) FROM commission_order WHERE strftime('%Y-%m',order_date/1000,'unixepoch')=?", (period,)).fetchone()[0]
        accrued_items = rows(conn.execute("""SELECT currency,COUNT(*) AS orders,ROUND(SUM(commission_usd),2) AS amount
            FROM commission_order WHERE strftime('%Y-%m',order_date/1000,'unixepoch')=? GROUP BY currency ORDER BY currency""", (period,)))
        eligible_orders = conn.execute("SELECT COUNT(*) FROM commission_order WHERE paid_month=? AND eligible=1", (period,)).fetchone()[0]
        eligible_items = rows(conn.execute("""SELECT currency,COUNT(*) AS orders,ROUND(SUM(commission_usd),2) AS amount
            FROM commission_order WHERE paid_month=? AND eligible=1 GROUP BY currency ORDER BY currency""", (period,)))
        exception_count = conn.execute("SELECT COUNT(*) FROM commission_order WHERE exceptions NOT IN ('[]','')").fetchone()[0]
        pending_rows = rows(conn.execute("SELECT currency,ROUND(SUM(remaining_amount),2) AS amount,COUNT(*) AS count FROM refund_adjustment WHERE status='open' GROUP BY currency"))
        batches = rows(conn.execute("SELECT b.*,(SELECT COUNT(*) FROM settlement_line l WHERE l.batch_id=b.batch_id AND l.line_kind='original') AS order_count FROM settlement_batch b WHERE period=? ORDER BY currency,staff_name", (period,)))
        trend = rows(conn.execute("""SELECT paid_month AS period,COUNT(*) AS orders,ROUND(SUM(commission_usd),2) AS commission_usd
            FROM commission_order WHERE paid_month IS NOT NULL AND eligible=1 AND currency='USD' GROUP BY paid_month ORDER BY paid_month DESC LIMIT 12"""))
        exceptions = rows(conn.execute("""SELECT co.order_id,o.name AS order_name,co.staff_name,co.exceptions,co.order_kind,co.kit_type
            FROM commission_order co JOIN orders o ON o.order_id=co.order_id WHERE co.exceptions NOT IN ('[]','') ORDER BY co.paid_month DESC LIMIT 8"""))
        for item in exceptions:
            item["exceptions"] = json.loads(item["exceptions"])
        return {"period": period,
                "accrued": {"orders": accrued_orders, "items": accrued_items},
                "eligible": {"orders": eligible_orders, "items": eligible_items},
                "open_exceptions": exception_count,
                "pending_refund": {"items": pending_rows, "count": sum(r["count"] for r in pending_rows)},
                "batches": batches, "trend": list(reversed(trend)), "exceptions": exceptions}
    if path == "/api/finance/settlements":
        where, params = ["1=1"], []
        for key in ["period", "status", "staff_id"]:
            if q.get(key):
                where.append(f"b.{key}=?")
                params.append(q[key])
        data = rows(conn.execute(f"SELECT b.*,(SELECT COUNT(*) FROM settlement_line l WHERE l.batch_id=b.batch_id AND l.line_kind='original') AS order_count FROM settlement_batch b WHERE {' AND '.join(where)} ORDER BY period DESC,currency,staff_name", params))
        return {"items": data, "total": len(data)}
    if path.startswith("/api/finance/settlements/"):
        try:
            batch_id = int(path.rsplit("/", 1)[1])
        except ValueError:
            return None
        return finance.settlement_detail(batch_id)
    if path == "/api/finance/orders":
        page, size = max(1, int(q.get("page", 1))), min(200, max(10, int(q.get("size", 50))))
        where, params = ["1=1"], []
        if q.get("q"):
            where.append("(o.name LIKE ? OR o.order_id LIKE ? OR c.name LIKE ? OR o.email LIKE ?)")
            params.extend([f"%{q['q']}%"] * 4)
        for key in ["kit_type", "paid_month", "staff_id"]:
            if q.get(key):
                where.append(f"co.{key}=?")
                params.append(q[key])
        if q.get("order_kind") in {"after_sales", "test"}:
            where.append("o.order_type=?")
            params.append("after_sales_order" if q["order_kind"] == "after_sales" else "test_order")
        elif q.get("order_kind"):
            where.append("co.order_kind=?")
            params.append(q["order_kind"])
        if q.get("eligible") in ("0", "1"):
            where.append("co.eligible=?")
            params.append(int(q["eligible"]))
        if q.get("exception") == "1":
            where.append("co.exceptions NOT IN ('[]','')")
        base = f"""FROM orders o LEFT JOIN customers c ON c.customer_id=o.customer_id
            LEFT JOIN commission_order co ON co.order_id=o.order_id
            WHERE (co.order_id IS NOT NULL OR o.order_type IN ('after_sales_order','test_order')) AND {' AND '.join(where)}"""
        total = conn.execute(f"SELECT COUNT(*) {base}", params).fetchone()[0]
        items = rows(conn.execute(f"""SELECT co.*,o.order_id AS source_order_id,o.name AS crm_order_name,o.currency AS source_currency,
            o.total_fcy,o.financial_status,o.paid_at AS crm_paid_at,o.order_type,
            c.name AS customer_name,o.email {base} ORDER BY co.order_date DESC,o.created_at DESC LIMIT ? OFFSET ?""", params + [size, (page - 1) * size]))
        for item in items:
            item["order_id"] = item.pop("source_order_id")
            item["order_name"] = item.pop("crm_order_name")
            item["currency"] = item.get("currency") or item.pop("source_currency")
            item["paid_at"] = item.get("paid_at") or item.pop("crm_paid_at")
        for item in items:
            item["exceptions"] = json.loads(item["exceptions"] or "[]")
        return {"items": items, "total": total, "page": page, "size": size}
    if path.startswith("/api/finance/orders/"):
        order_id = path.rsplit("/", 1)[1]
        order = conn.execute("SELECT o.*,c.name AS customer_name,o.email FROM orders o LEFT JOIN customers c ON c.customer_id=o.customer_id WHERE o.order_id=?", (order_id,)).fetchone()
        if not order:
            raise ValueError("订单不存在")
        commissions = rows(conn.execute("SELECT * FROM commission_order WHERE order_id=? ORDER BY staff_name", (order_id,)))
        commission_lines = {}
        for item in commissions:
            item["exceptions"] = json.loads(item["exceptions"] or "[]")
            details = json.loads(item["line_details"] or "[]")
            commission_lines.update((line["line_id"], line) for line in details)
            item["detail"] = json.dumps({"line_details": details,
                                          "payment_source": item["payment_source"]}, ensure_ascii=False)
        currency = (order["currency"] or "").strip().upper()
        lines = rows(conn.execute("SELECT * FROM order_lines WHERE order_id=? ORDER BY line_id", (order_id,)))
        for line in lines:
            gross, discount = finance.order_line_amounts(line, currency)
            calculated = commission_lines.get(line["line_id"])
            same_basis = calculated and calculated.get("currency") == currency
            if same_basis and discount is not None:
                discount = calculated["discount_usd"]
            line["gross_order_currency"] = gross
            line["discount_order_currency"] = discount
            line["net_order_currency"] = None
            if gross is not None and discount is not None:
                line["net_order_currency"] = calculated["net_usd"] if same_basis else gross - discount
        payment_invoices = [dict(inv) for inv in conn.execute("SELECT * FROM payment_invoice") if order_id in json.loads(inv["order_ids"] or "[]")]
        aftersales = [after_sales_dict(r) for r in conn.execute("SELECT * FROM after_sales WHERE order_id=?", (order_id,))]
        return {"order": dict(order), "lines": lines,
                "commissions": commissions, "payment_invoices": payment_invoices,
                "commercial_invoices": rows(conn.execute("SELECT * FROM commercial_invoice WHERE order_id=?", (order_id,))),
                "after_sales": aftersales,
                "refunds": rows(conn.execute("SELECT r.*,n.cn_no,n.status AS cn_status FROM refund_detail r LEFT JOIN credit_note n ON n.credit_note_id=r.credit_note_id WHERE r.order_id=?", (order_id,))),
                "reviews": rows(conn.execute("SELECT * FROM order_review WHERE order_id=? ORDER BY reviewed_at DESC", (order_id,))),
                "batches": rows(conn.execute("SELECT b.*,l.line_kind,l.amount FROM settlement_line l JOIN settlement_batch b ON b.batch_id=l.batch_id WHERE l.order_id=? ORDER BY b.period", (order_id,)))}
    if path == "/api/finance/payments":
        wanted_order, wanted_status = q.get("order_id"), q.get("status")
        order_names = {r[0]: r[1] for r in conn.execute("SELECT order_id,name FROM orders")}
        items = []
        matched = 0
        for row in conn.execute("SELECT * FROM payment_invoice ORDER BY created_at DESC"):
            ids = json.loads(row["order_ids"] or "[]")
            if wanted_order and wanted_order not in ids:
                continue
            if wanted_status and row["status"] != wanted_status:
                continue
            matched += 1
            if len(items) >= 500:
                continue
            item = dict(row)
            item["order_id"] = ids[0] if ids else None
            item["order_name"] = order_names.get(item["order_id"])
            items.append(item)
        return {"items": items, "total": matched, "status_options": PI_STATUS}
    if path == "/api/finance/after-sales":
        items = [after_sales_dict(r) for r in conn.execute("SELECT * FROM after_sales ORDER BY created_at DESC LIMIT 500")]
        order_names = {r[0]: r[1] for r in conn.execute("SELECT order_id,name FROM orders")}
        for item in items:
            item["order_name"] = order_names.get(item.get("order_id"))
        return {"items": items, "credit_notes": rows(conn.execute("SELECT * FROM credit_note ORDER BY created_at DESC LIMIT 500")), "total": len(items)}
    if path == "/api/finance/refunds":
        adjustments = rows(conn.execute("SELECT * FROM refund_adjustment ORDER BY event_month DESC,adjustment_id DESC LIMIT 500"))
        for item in adjustments:
            item["source_batch_id"] = item["original_batch_id"]
            item["adjustment_type"] = "manual" if item["refund_key"].startswith("manual:") else "refund"
            item["detail"] = {"reason": item["reason"], "refund_key": item["refund_key"]}
        return {"items": adjustments, "total": len(adjustments)}
    if path == "/api/finance/exceptions":
        items = []
        for r in conn.execute("""SELECT co.order_id,o.name AS order_name,co.staff_id,co.staff_name,co.order_kind,co.kit_type,
            co.eligible,co.exceptions,co.paid_month FROM commission_order co JOIN orders o ON o.order_id=co.order_id
            WHERE co.exceptions NOT IN ('[]','')"""):
            for exc in json.loads(r["exceptions"]):
                code = exc if isinstance(exc, str) else exc.get("code", "unknown")
                message = "" if isinstance(exc, str) else exc.get("message", "")
                item = dict(r)
                item.pop("exceptions")
                item.update(code=code, message=message, status="open")
                items.append(item)
        if q.get("type"):
            items = [i for i in items if i["code"] == q["type"]]
        if q.get("q"):
            items = [i for i in items if q["q"].lower() in (str(i.get("order_name", "")) + str(i.get("order_id", ""))).lower()]
        items.sort(key=lambda i: str(i.get("paid_month") or ""), reverse=True)
        return page_data(items, max(1, int(q.get("page", 1))), min(200, max(10, int(q.get("size", 50)))))
    if path == "/api/finance/rules/staff":
        return {"items": rows(conn.execute("SELECT r.*,s.name AS crm_staff_name FROM staff_rule r LEFT JOIN staff s ON s.staff_id=r.staff_id ORDER BY r.staff_name,r.effective_from"))}
    if path == "/api/finance/fx":
        sql = "SELECT period,currency,cny_per_100 AS quote_cny,rate_date,source AS source_name,1 AS locked FROM fx_rate"
        if q.get("period"):
            return {"items": rows(conn.execute(sql + " WHERE period=? ORDER BY currency", (q["period"],)))}
        return {"items": rows(conn.execute(sql + " ORDER BY period DESC,currency LIMIT 500"))}
    if path == "/api/finance/audit":
        items = rows(conn.execute("SELECT * FROM finance_audit ORDER BY audit_id DESC LIMIT 500"))
        for item in items:
            item["actor"] = item["operator"]
            item["detail"] = json.dumps({"new": json.loads(item["new_value"] or "null"), "reason": item["reason"]}, ensure_ascii=False)
        return {"items": items}
    return None


def _sync_worker():
    try:
        result = sync.run_sync()
        if not result.get("ok"):
            SYNC_STATE.update(last_result=result, error=result.get("error") or "同步失败")
            return
        result["commission_recalculate"] = finance.recalculate()
        SYNC_STATE.update(last_result=result, error=None)
    except Exception as exc:
        SYNC_STATE["error"] = str(exc)
    finally:
        SYNC_STATE.update(running=False, finished_at=finance.now_ms())


def post(path, data):
    conn = database.connect()
    try:
        return _post(conn, path, data)
    finally:
        conn.close()


def _post(conn, path, data):
    if path == "/api/finance/sync":
        with SYNC_LOCK:
            if SYNC_STATE["running"]:
                return {"ok": True, "message": "同步正在进行", "sync": SYNC_STATE}
            SYNC_STATE.update(running=True, error=None, started_at=finance.now_ms(), finished_at=None)
            threading.Thread(target=_sync_worker, daemon=True).start()
        return {"ok": True, "message": "已启动后台同步", "sync": SYNC_STATE}
    if path == "/api/finance/recalculate":
        return finance.recalculate()
    if path == "/api/finance/settlements/generate":
        return finance.generate_settlements(data["period"])
    if path.startswith("/api/finance/settlements/") and path.endswith("/action"):
        return finance.batch_action(int(path.split("/")[-2]), data["action"], payment_ref=data.get("payment_ref", ""))
    if path.startswith("/api/finance/orders/") and path.endswith("/review"):
        order_id, code, action = path.split("/")[-2], data.get("code"), data.get("action")
        resolution, note = data.get("resolution"), data.get("note", "")
        if action not in {"resolve", "ignore"}:
            raise ValueError("复核动作仅支持 resolve / ignore")
        if code not in finance.REVIEWABLE_EXCEPTIONS:
            raise ValueError("该异常需通过同步、规则配置或人工调整处理，不能直接批准")
        if code == "missing_paid_at" and action == "resolve":
            if not resolution:
                raise ValueError("请录入最终全额回款日期")
            try:
                paid_at = int(datetime.fromisoformat(resolution).replace(tzinfo=timezone.utc).timestamp() * 1000)
            except ValueError as exc:
                raise ValueError("最终回款日期格式不正确") from exc
            with conn:
                conn.execute("UPDATE orders SET paid_at=? WHERE order_id=?", (paid_at, order_id))
        if resolution:
            note = f"复核选择：{resolution}；{note}".strip("；")
        decision = "approved" if action == "resolve" else "rejected"
        return finance.review_order(order_id, code, decision, note)
    if path == "/api/finance/refunds/manual":
        staff_id = data.get("staff_id")
        if not staff_id:
            staff_rows = conn.execute("SELECT staff_id FROM commission_order WHERE order_id=?", (data["order_id"],)).fetchall()
            if len(staff_rows) != 1:
                raise ValueError("该订单有多名销售，请明确选择调整归属")
            staff_id = staff_rows[0][0]
        return finance.add_manual_adjustment(data["order_id"], staff_id, float(data["amount"]), data.get("reason", ""), data["event_month"])
    if path == "/api/finance/fx":
        return finance.save_fx(data["period"], data["currency"], float(data["quote_cny"]), data["rate_date"], data.get("source_name", "中国银行外汇牌价"))
    if path == "/api/finance/rules/staff":
        original = data.get("original_staff_id") or data["staff_id"]
        if original != data["staff_id"] and not original.startswith("manual:"):
            raise ValueError("已绑定 CRM 的规则不能直接改成其他销售，请新增规则")
        result = finance.save_staff_rule(data)
        if original != data["staff_id"]:
            with conn:
                old = conn.execute("SELECT * FROM staff_rule WHERE staff_id=?", (original,)).fetchone()
                conn.execute("DELETE FROM staff_rule WHERE staff_id=?", (original,))
                finance_db.audit(conn, "staff_rule", original, "bind_manual_rule", dict(old) if old else None, {"bound_staff_id": data["staff_id"]})
        return result
    if path == "/api/finance/rules/skus":
        sku = data["sku_key"]
        with conn:
            old = conn.execute("SELECT * FROM sku_rule WHERE sku_key=?", (sku,)).fetchone()
            conn.execute("""INSERT INTO sku_rule(sku_key,commissionable,category,kit_role,note) VALUES(?,?,?,?,?)
                ON CONFLICT(sku_key) DO UPDATE SET commissionable=excluded.commissionable,category=excluded.category,kit_role=excluded.kit_role,note=excluded.note""",
                (sku, int(data["commissionable"]), data.get("category", ""), data.get("kit_role", ""), data.get("note", "")))
            finance_db.audit(conn, "sku_rule", sku, "save", dict(old) if old else None, data)
        return {"ok": True}
    return None
