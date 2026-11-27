"""增量同步：按 _updatedAt 高水位把 OpenAPI 记录拉进 SQLite（带全量兜底）。"""
from __future__ import annotations

import threading
import time
from typing import Any

from . import config, database, finance_db
from .crm import CRMClient, CRMError

SELECT_FIELDS: dict[str, list[str]] = {
    "staff": [
        "_id", "_updatedAt", "sales_agent", "agent_id", "type", "status",
        "starter_kit_commission", "reorder_commission", "countries",
    ],
    "customer": [
        "_id", "_updatedAt", "client_name", "client_id", "sales_consultant",
        "customer_order_count", "generation_carried", "display_kit", "reorder",
    ],
    "order": [
        "_id", "_updatedAt", "name", "shopify_id", "customer", "financial_status_1", "paid_at",
        "fulfil_lment_status", "order_type", "total_fcy", "total_usd", "subtotal_usd", "subtotal_fcy",
        "shipping_fcy", "shipping_usd", "taxes_fcy", "taxes_usd", "discount_amount_fcy",
        "discount_amount_usd", "glasses_total", "ring_total_count", "customer_order_count",
        "created_time", "email", "customer_country", "sales_entity", "total_currency_fcy_1",
    ],
    "order_details": [
        "_id", "_updatedAt", "order", "lineitem_sku", "lineitem_title", "lineitem_quantity",
        "lineitem_price_fcy", "lineitem_price_usd", "formula_c18cb5234f3", "lookup_8e2853ef075",
        "invoiced_quantity", "formula_a679efdeb89", "fulfillment_status_1",
        "sales_consultant", "customer", "glasses_quantity", "ring_count",
        "plain_light", "refraction", "progressive_process", "color_glasses", "order_date",
    ],
    "order_details_discount": [
        "_id", "_updatedAt", "allocated_amount", "shop_money_amount", "presentment_money_amount", "title",
    ],
    "payment_invoice": [
        "_id", "_createdAt", "_updatedAt", "pi_no", "order", "after_sales_order", "customer", "currency",
        "invoice_date", "created_at", "subtotal_amount", "shipping_amount", "discount_amount", "tax_amount",
        "total_amount", "total_amount_1", "status",
    ],
    "commercial_invoice": [
        "_id", "_createdAt", "_updatedAt", "ci_no", "order", "lookup_e44665bb2bb", "payment_invoice",
        "customer", "currency", "invoice_date", "subtotal_amount", "shipping_amount", "discount_amount",
        "tax_amount", "total_amount", "status",
    ],
    "after_sales_order": [
        "_id", "_createdAt", "_updatedAt", "as_id", "order", "customer", "as_type", "status",
        "refund_status", "description", "currency_code",
    ],
    "credit_note": [
        "_id", "_createdAt", "_updatedAt", "cn_no", "order_no", "customer", "status", "currency_code",
    ],
    "refund_details": [
        "_id", "_createdAt", "_updatedAt", "lookup_1e244ada11f", "order_no", "description", "qty", "sku",
    ],
}

# API 对象名 → 本地表/写入函数
OBJECT_API_NAME = {
    "staff": "sales_staff",
    "customer": "customer",
    "order": "order",
    "order_details": "order_details",
    "order_details_discount": "order_details_discount",
    "payment_invoice": "payment_invoice",
    "commercial_invoice": "commercial_invoice",
    "after_sales_order": "after_sales_order",
    "credit_note": "credit_note",
    "refund_details": "refund_details",
}

# 字典对象：lookup 字段只回 _id，需要拉字典解析显示名
DICT_OBJECTS = {
    "country": ["_id", "_name"],
    "sales_entity": ["_id", "entity_name"],
    "currency": ["_id", "iso_code"],
}


def sync_dicts(client: CRMClient) -> dict[str, int]:
    """全量拉取国家/签约主体/币种字典（量小），供订单显示名解析。"""
    counts: dict[str, int] = {}
    conn = database.connect()
    with database._LOCK:
        for obj, fields in DICT_OBJECTS.items():
            n = 0
            for record in client.iter_all(obj, fields):
                name = record.get("entity_name") or record.get("iso_code")
                if name is None:
                    disp = record.get("_name")
                    if isinstance(disp, dict):
                        name = next((str(v) for v in disp.values() if v), None)
                    elif disp is not None:
                        name = str(disp)
                database.upsert_dict(conn, obj, str(record["_id"]), name)
                n += 1
            counts[obj] = n
        conn.commit()
    conn.close()
    return counts

_status_lock = threading.RLock()
STATUS: dict[str, Any] = {"running": False, "started_at": None, "logs": [], "progress": ""}


def get_status() -> dict[str, Any]:
    with _status_lock:
        return dict(STATUS)


def _set(**kw: Any) -> None:
    with _status_lock:
        STATUS.update(kw)


def _watermark(conn, obj: str) -> int | None:
    row = conn.execute("SELECT watermark FROM sync_state WHERE object=?", (obj,)).fetchone()
    return row["watermark"] if row and row["watermark"] else None


def _sync_one(client: CRMClient, local_obj: str) -> dict[str, Any]:
    api_obj = OBJECT_API_NAME[local_obj]
    fields = SELECT_FIELDS[local_obj]
    started = int(time.time() * 1000)
    pulled = 0
    max_updated: int | None = None
    incremental = True

    conn = database.connect()
    wm = _watermark(conn, api_obj)
    conditions = None
    if wm:
        # 优先走高水位增量；若该环境不支持 greaterThan 则回退全量
        conditions = [client.cond_greater("_updatedAt", api_obj, wm)]
    try:
        iterator = client.iter_all(api_obj, fields, conditions=conditions)
        upsert = {
            "order": database.upsert_order,
            "order_details": database.upsert_line,
            "staff": database.upsert_staff,
            "customer": database.upsert_customer,
            "order_details_discount": lambda c, r: finance_db.upsert_finance_record(c, "order_details_discount", r),
            "payment_invoice": lambda c, r: finance_db.upsert_finance_record(c, "payment_invoice", r),
            "commercial_invoice": lambda c, r: finance_db.upsert_finance_record(c, "commercial_invoice", r),
            "after_sales_order": lambda c, r: finance_db.upsert_finance_record(c, "after_sales_order", r),
            "credit_note": lambda c, r: finance_db.upsert_finance_record(c, "credit_note", r),
            "refund_details": lambda c, r: finance_db.upsert_finance_record(c, "refund_details", r),
        }[local_obj]
        with database._LOCK:
            for record in iterator:
                updated = database.to_num(record.get("_updatedAt"))
                updated_i = int(updated) if updated is not None else None
                database.upsert_raw(conn, api_obj, record, updated_i)
                upsert(conn, record)
                pulled += 1
                if updated_i is not None and (max_updated is None or updated_i > max_updated):
                    max_updated = updated_i
                if pulled % 100 == 0:
                    conn.commit()
                    _set(progress=f"{api_obj} 已同步 {pulled} 条")
            new_wm = max_updated if max_updated is not None else wm
            if new_wm is not None:
                database.set_watermark(conn, api_obj, new_wm)
            database.write_log(conn, api_obj, started, pulled, "success",
                               "incremental" if wm else "full")
            conn.commit()
    except CRMError as exc:
        if exc.code == "k_ec_000015" and wm:  # 增量操作符不支持，回退全量
            incremental = False
            conn.rollback()
            return _full_fallback(client, local_obj, started)
        with database._LOCK:
            database.write_log(conn, api_obj, started, pulled, "failed", str(exc))
            conn.commit()
        raise
    finally:
        conn.close()
    return {"object": api_obj, "pulled": pulled, "mode": "incremental" if incremental and wm else "full"}


def _full_fallback(client: CRMClient, local_obj: str, started: int) -> dict[str, Any]:
    api_obj = OBJECT_API_NAME[local_obj]
    fields = SELECT_FIELDS[local_obj]
    pulled = 0
    max_updated = None
    conn = database.connect()
    upsert = {
        "order": database.upsert_order,
        "order_details": database.upsert_line,
        "staff": database.upsert_staff,
        "customer": database.upsert_customer,
        "order_details_discount": lambda c, r: finance_db.upsert_finance_record(c, "order_details_discount", r),
        "payment_invoice": lambda c, r: finance_db.upsert_finance_record(c, "payment_invoice", r),
        "commercial_invoice": lambda c, r: finance_db.upsert_finance_record(c, "commercial_invoice", r),
        "after_sales_order": lambda c, r: finance_db.upsert_finance_record(c, "after_sales_order", r),
        "credit_note": lambda c, r: finance_db.upsert_finance_record(c, "credit_note", r),
        "refund_details": lambda c, r: finance_db.upsert_finance_record(c, "refund_details", r),
    }[local_obj]
    with database._LOCK:
        for record in client.iter_all(api_obj, fields):
            updated = database.to_num(record.get("_updatedAt"))
            updated_i = int(updated) if updated is not None else None
            database.upsert_raw(conn, api_obj, record, updated_i)
            upsert(conn, record)
            pulled += 1
            if updated_i is not None and (max_updated is None or updated_i > max_updated):
                max_updated = updated_i
        if max_updated is not None:
            database.set_watermark(conn, api_obj, max_updated)
        database.write_log(conn, api_obj, started, pulled, "success", "full-fallback")
        conn.commit()
    conn.close()
    return {"object": api_obj, "pulled": pulled, "mode": "full-fallback"}


def run_sync(objects: list[str] | None = None) -> dict[str, Any]:
    """供后台线程调用。objects 用本地对象名（staff/customer/order/order_details）。"""
    if not config.has_credentials():
        result = {"ok": False, "error": "未配置 API 凭证（CRM_CLIENT_ID / CRM_CLIENT_SECRET）"}
        _set(running=False, progress=result["error"])
        return result

    with _status_lock:
        if STATUS["running"]:
            return {"ok": False, "error": "同步正在进行中"}
        _set(running=True, started_at=int(time.time() * 1000), progress="开始同步", logs=[])

    targets = objects or [
        "staff", "customer", "order", "order_details", "order_details_discount",
        "payment_invoice", "commercial_invoice", "after_sales_order", "credit_note", "refund_details",
    ]
    client = CRMClient()
    results = []
    try:
        if "order" in targets:
            _set(progress="正在同步 国家/主体/币种 字典 ...")
            sync_dicts(client)
        for local_obj in targets:
            _set(progress=f"正在同步 {OBJECT_API_NAME[local_obj]} ...")
            info = _sync_one(client, local_obj)
            results.append(info)
            with _status_lock:
                STATUS["logs"].append(info)
        _set(progress="正在汇总订单行折扣 ...")
        conn = database.connect()
        with database._LOCK:
            finance_db.refresh_line_discounts(conn)
        conn.close()
        _set(running=False, progress="同步完成；请重新计算应计佣金", logs=results)
        return {"ok": True, "results": results}
    except Exception as exc:  # noqa: BLE001 - 任何异常都要释放运行态
        _set(running=False, progress=f"同步失败：{exc}")
        return {"ok": False, "error": str(exc), "results": results}


def start_sync_background(objects: list[str] | None = None) -> None:
    threading.Thread(target=run_sync, args=(objects,), daemon=True).start()
