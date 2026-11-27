"""佣金计算引擎：SKU 判型 + 首单/复购 + 人员两档费率，产出可审计的逐行结果。"""
from __future__ import annotations

import time
from typing import Any

from . import classifier, config, database


def _first_pack_order_ids(conn) -> set[str]:
    """每个客户最早的一单视为首包；按 created_at 排序，缺失时退回 updated_at。"""
    rows = conn.execute(
        """SELECT o.order_id FROM orders o
           JOIN (SELECT customer_id, MIN(COALESCE(created_at, updated_at)) AS ts
                 FROM orders WHERE customer_id IS NOT NULL GROUP BY customer_id) m
           ON o.customer_id = m.customer_id
          AND COALESCE(o.created_at, o.updated_at) = m.ts"""
    ).fetchall()
    return {r["order_id"] for r in rows}


def _line_amount(ln, currency: str) -> tuple[float | None, str]:
    qty = ln["qty"] or 0
    if currency == "USD":
        price = ln["price_usd"]
        if price is not None:
            return price * qty, "USD"
        if ln["price_fcy"] is not None:  # 测试数据缺 USD 时退回原币并标注
            return ln["price_fcy"] * qty, "FCY_FALLBACK"
        return None, "NO_AMOUNT"
    total = ln["line_total_fcy"]
    if total is not None:
        return total, "FCY"
    if ln["price_fcy"] is not None:
        return ln["price_fcy"] * qty, "FCY"
    return None, "NO_AMOUNT"


def run_calculation(note: str = "") -> dict[str, Any]:
    started = int(time.time() * 1000)
    conn = database.connect()
    with database._LOCK:
        exact, prefixes = classifier.load_rules(conn)
        staff_rows = {r["staff_id"]: r for r in conn.execute("SELECT * FROM staff").fetchall()}
        customer_names = {r["customer_id"]: r["name"]
                          for r in conn.execute("SELECT customer_id,name FROM customers").fetchall()}
        first_pack = _first_pack_order_ids(conn)
        lines = conn.execute("SELECT * FROM order_lines ORDER BY order_id,line_id").fetchall()

        cur = conn.execute(
            "INSERT INTO commission_run(created_at,currency,note) VALUES(?,?,?)",
            (started, config.COMMISSION_CURRENCY, note))
        run_id = cur.lastrowid

        total_commission = 0.0
        unknown_count = exception_count = 0
        per_order: dict[str, list[dict]] = {}

        for ln in lines:
            rule = classifier.classify_sku(ln["sku"], exact, prefixes)
            is_first = 1 if ln["order_id"] in first_pack else 0
            amount, amount_flag = _line_amount(ln, config.COMMISSION_CURRENCY)
            staff = staff_rows.get(ln["consultant_id"]) if ln["consultant_id"] else None
            staff_name = staff["name"] if staff else None

            status, reason, rate, commission = "excluded", rule["kit_role"], None, 0.0

            if rule["kit_role"] == "unknown":
                status, reason = "unknown", "SKU 未归类"
                unknown_count += 1
            elif rule["commissionable"]:
                if not ln["consultant_id"]:
                    status, reason = "exception", "缺少销售顾问"
                    exception_count += 1
                elif amount is None:
                    status, reason = "exception", "缺少单价/数量"
                    exception_count += 1
                elif staff is None:
                    status, reason = "exception", "销售顾问主数据缺失"
                    exception_count += 1
                else:
                    rate = staff["starter_rate"] if is_first else staff["reorder_rate"]
                    if rate is None:
                        status, reason = "exception", "费率未配置"
                        exception_count += 1
                    else:
                        status, reason = "ok", amount_flag
                        commission = round((amount or 0) * rate, 2)
                        total_commission += commission

            conn.execute(
                """INSERT INTO commission_result(run_id,order_id,line_id,sku,staff_id,staff_name,
                   customer_id,category,kit_role,is_first_pack,qty,amount,rate,commission,currency,status,reason)
                   VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (run_id, ln["order_id"], ln["line_id"], ln["sku"], ln["consultant_id"], staff_name,
                 ln["customer_id"], rule["category"], rule["kit_role"], is_first, ln["qty"],
                 amount, rate, commission, config.COMMISSION_CURRENCY, status, reason))
            per_order.setdefault(ln["order_id"], []).append({"sku": ln["sku"], "rule": rule})

        line_count = len(lines)
        conn.execute("UPDATE commission_run SET line_count=?,commission_total=?,unknown_count=?,"
                     "exception_count=? WHERE run_id=?",
                     (line_count, round(total_commission, 2), unknown_count, exception_count, run_id))
        conn.commit()
    conn.close()
    return {"run_id": run_id, "line_count": line_count,
            "commission_total": round(total_commission, 2),
            "unknown_count": unknown_count, "exception_count": exception_count,
            "currency": config.COMMISSION_CURRENCY}


def list_runs(limit: int = 20) -> list[dict]:
    conn = database.connect()
    rows = conn.execute("SELECT * FROM commission_run ORDER BY run_id DESC LIMIT ?", (limit,)).fetchall()
    conn.close()
    return [dict(r) for r in rows]


def list_results(run_id: int | None = None, status: str | None = None,
                 staff_id: str | None = None, only_unknown: bool = False,
                 category: str | None = None, sku: str | None = None,
                 is_first: int | None = None,
                 limit: int = 200, offset: int = 0) -> dict:
    conn = database.connect()
    if run_id is None:
        row = conn.execute("SELECT MAX(run_id) AS rid FROM commission_run").fetchone()
        run_id = row["rid"]
    where, params = ["run_id=?"], [run_id]
    if status:
        where.append("status=?"); params.append(status)
    if staff_id:
        where.append("staff_id=?"); params.append(staff_id)
    if only_unknown:
        where.append("status='unknown'")
    if category:
        where.append("category=?"); params.append(category)
    if sku:
        where.append("sku LIKE ?"); params.append(f"%{sku}%")
    if is_first is not None:
        where.append("is_first_pack=?"); params.append(1 if is_first else 0)
    clause = "WHERE " + " AND ".join(where)
    total = conn.execute(f"SELECT COUNT(*) c FROM commission_result {clause}", params).fetchone()["c"]
    rows = conn.execute(
        f"SELECT * FROM commission_result {clause} ORDER BY id LIMIT ? OFFSET ?",
        params + [limit, offset]).fetchall()
    conn.close()
    return {"run_id": run_id, "total": total, "items": [dict(r) for r in rows]}


def summary(run_id: int | None = None) -> dict:
    conn = database.connect()
    if run_id is None:
        run_id = conn.execute("SELECT MAX(run_id) rid FROM commission_run").fetchone()["rid"]
    if run_id is None:
        conn.close()
        return {"run_id": None}
    by_staff = conn.execute(
        """SELECT staff_id, staff_name,
                  SUM(CASE WHEN is_first_pack=1 THEN 1 ELSE 0 END) first_lines,
                  SUM(CASE WHEN is_first_pack=0 THEN 1 ELSE 0 END) reorder_lines,
                  ROUND(SUM(commission),2) commission,
                  COUNT(*) lines
           FROM commission_result WHERE run_id=? AND status='ok'
           GROUP BY staff_id ORDER BY commission DESC""", (run_id,)).fetchall()
    by_category = conn.execute(
        """SELECT category, kit_role, status, COUNT(*) cnt, ROUND(SUM(commission),2) commission
           FROM commission_result WHERE run_id=? GROUP BY category,kit_role,status
           ORDER BY cnt DESC""", (run_id,)).fetchall()
    run = conn.execute("SELECT * FROM commission_run WHERE run_id=?", (run_id,)).fetchone()
    conn.close()
    return {"run_id": run_id, "run": dict(run) if run else None,
            "by_staff": [dict(r) for r in by_staff],
            "by_category": [dict(r) for r in by_category]}
