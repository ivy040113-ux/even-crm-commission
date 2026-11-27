"""财务结算数据模型、CRM 财务对象写入与规则种子。

旧 commission_run / commission_result 始终保持不变；本模块的表用于正式财务口径。
"""
from __future__ import annotations

import json
import time
import unicodedata
from typing import Any

from . import database


FINANCE_SCHEMA = """
CREATE TABLE IF NOT EXISTS order_discount (
  discount_id TEXT PRIMARY KEY, allocated_amount REAL, usd_amount REAL, fcy_amount REAL,
  title TEXT, updated_at INTEGER, raw TEXT
);
CREATE TABLE IF NOT EXISTS payment_invoice (
  invoice_id TEXT PRIMARY KEY, pi_no TEXT, order_ids TEXT, aftersales_ids TEXT,
  customer_id TEXT, currency TEXT, invoice_date TEXT, subtotal_amount REAL,
  shipping_amount REAL, discount_amount REAL, tax_amount REAL, total_amount REAL,
  status TEXT, payment_status TEXT, paid_amount REAL, outstanding_amount REAL,
  created_at INTEGER, updated_at INTEGER, raw TEXT
);
CREATE INDEX IF NOT EXISTS idx_pi_status ON payment_invoice(payment_status);
CREATE TABLE IF NOT EXISTS commercial_invoice (
  invoice_id TEXT PRIMARY KEY, ci_no TEXT, order_id TEXT, aftersales_id TEXT,
  payment_invoice_id TEXT, customer_id TEXT, currency TEXT, invoice_date TEXT,
  subtotal_amount REAL, shipping_amount REAL, discount_amount REAL, tax_amount REAL,
  total_amount REAL, status TEXT, payment_status TEXT, created_at INTEGER, updated_at INTEGER, raw TEXT
);
CREATE INDEX IF NOT EXISTS idx_ci_order ON commercial_invoice(order_id);
CREATE TABLE IF NOT EXISTS after_sales (
  aftersales_id TEXT PRIMARY KEY, as_no TEXT, order_id TEXT, customer_id TEXT,
  as_type TEXT, status TEXT, refund_status TEXT, refund_amount REAL, currency TEXT,
  created_at INTEGER, updated_at INTEGER, raw TEXT
);
CREATE INDEX IF NOT EXISTS idx_as_order ON after_sales(order_id);
CREATE TABLE IF NOT EXISTS credit_note (
  credit_note_id TEXT PRIMARY KEY, cn_no TEXT, order_ids TEXT, customer_id TEXT,
  amount REAL, used_amount REAL, balance REAL, status TEXT, currency TEXT,
  tax_amount REAL, logistics_fee REAL, created_at INTEGER, updated_at INTEGER, raw TEXT
);
CREATE TABLE IF NOT EXISTS refund_detail (
  refund_id TEXT PRIMARY KEY, credit_note_id TEXT, order_id TEXT, sku TEXT,
  description TEXT, unit_price REAL, qty REAL, refund_amount REAL,
  created_at INTEGER, updated_at INTEGER, raw TEXT
);
CREATE INDEX IF NOT EXISTS idx_refund_order ON refund_detail(order_id);
CREATE TABLE IF NOT EXISTS staff_rule (
  rule_id INTEGER PRIMARY KEY AUTOINCREMENT, staff_id TEXT NOT NULL, staff_name TEXT NOT NULL,
  effective_from TEXT NOT NULL, effective_to TEXT, starter_rate REAL NOT NULL,
  reorder_rate REAL NOT NULL, signing_fee REAL NOT NULL DEFAULT 0,
  signing_fee_currency TEXT NOT NULL DEFAULT 'EUR', settlement_currency TEXT NOT NULL,
  note TEXT, created_at INTEGER NOT NULL,
  UNIQUE(staff_id,effective_from)
);
CREATE INDEX IF NOT EXISTS idx_staff_rule_dates ON staff_rule(staff_id,effective_from,effective_to);
CREATE TABLE IF NOT EXISTS fx_rate (
  period TEXT NOT NULL, currency TEXT NOT NULL, cny_per_100 REAL NOT NULL,
  rate_date TEXT NOT NULL, source TEXT NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY(period,currency)
);
CREATE TABLE IF NOT EXISTS order_review (
  order_id TEXT NOT NULL, review_type TEXT NOT NULL, decision TEXT NOT NULL,
  note TEXT, reviewed_by TEXT NOT NULL, reviewed_at INTEGER NOT NULL,
  PRIMARY KEY(order_id,review_type)
);
CREATE TABLE IF NOT EXISTS commission_order (
  order_id TEXT NOT NULL, staff_id TEXT NOT NULL DEFAULT '', staff_name TEXT,
  customer_id TEXT, order_name TEXT, order_date INTEGER, order_kind TEXT,
  kit_type TEXT, kit_review_required INTEGER DEFAULT 0, currency TEXT,
  gross_base_usd REAL DEFAULT 0, discount_usd REAL DEFAULT 0, net_base_usd REAL DEFAULT 0,
  pre_refund_commission_usd REAL DEFAULT 0, refund_before_usd REAL DEFAULT 0,
  commission_usd REAL DEFAULT 0, rate REAL, signing_fee REAL DEFAULT 0,
  signing_fee_currency TEXT, settlement_currency TEXT, payment_status TEXT,
  paid_at INTEGER, paid_month TEXT, payment_source TEXT, eligible INTEGER DEFAULT 0,
  exceptions TEXT DEFAULT '[]', line_details TEXT DEFAULT '[]', calculated_at INTEGER,
  PRIMARY KEY(order_id,staff_id)
);
CREATE INDEX IF NOT EXISTS idx_co_month ON commission_order(paid_month,staff_id);
CREATE INDEX IF NOT EXISTS idx_co_eligible ON commission_order(eligible,paid_month);
CREATE TABLE IF NOT EXISTS settlement_batch (
  batch_id INTEGER PRIMARY KEY AUTOINCREMENT, period TEXT NOT NULL, staff_id TEXT NOT NULL,
  staff_name TEXT, currency TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft',
  original_amount REAL DEFAULT 0, adjustment_amount REAL DEFAULT 0,
  payable_amount REAL DEFAULT 0, pending_offset REAL DEFAULT 0,
  fx_snapshot TEXT DEFAULT '{}', created_by TEXT, created_at INTEGER,
  confirmed_at INTEGER, locked_at INTEGER, paid_at INTEGER, payment_ref TEXT,
  UNIQUE(period,staff_id)
);
CREATE TABLE IF NOT EXISTS settlement_line (
  line_id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id INTEGER NOT NULL,
  order_id TEXT, staff_id TEXT, line_kind TEXT NOT NULL, order_name TEXT,
  order_date INTEGER, paid_month TEXT, net_base_usd REAL DEFAULT 0,
  rate REAL, commission_usd REAL DEFAULT 0, signing_fee REAL DEFAULT 0,
  amount REAL NOT NULL, currency TEXT NOT NULL, source_batch_id INTEGER,
  detail TEXT DEFAULT '{}', created_at INTEGER,
  UNIQUE(batch_id,order_id,line_kind)
);
CREATE INDEX IF NOT EXISTS idx_sl_order ON settlement_line(order_id);
CREATE TABLE IF NOT EXISTS refund_adjustment (
  adjustment_id INTEGER PRIMARY KEY AUTOINCREMENT, refund_key TEXT NOT NULL UNIQUE,
  order_id TEXT NOT NULL, staff_id TEXT NOT NULL, staff_name TEXT, currency TEXT NOT NULL,
  original_batch_id INTEGER, original_line_id INTEGER, amount REAL NOT NULL,
  remaining_amount REAL NOT NULL, event_at INTEGER, event_month TEXT,
  reason TEXT, status TEXT NOT NULL DEFAULT 'open', created_at INTEGER
);
CREATE TABLE IF NOT EXISTS settlement_allocation (
  allocation_id INTEGER PRIMARY KEY AUTOINCREMENT, adjustment_id INTEGER NOT NULL,
  batch_id INTEGER NOT NULL, amount REAL NOT NULL, created_at INTEGER,
  UNIQUE(adjustment_id,batch_id)
);
CREATE TABLE IF NOT EXISTS finance_audit (
  audit_id INTEGER PRIMARY KEY AUTOINCREMENT, entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL, action TEXT NOT NULL, old_value TEXT, new_value TEXT,
  operator TEXT, reason TEXT, created_at INTEGER NOT NULL
);
"""


ORDER_COLUMNS = {
    "paid_at": "INTEGER", "subtotal_fcy": "REAL", "shipping_fcy": "REAL",
    "shipping_usd": "REAL", "taxes_fcy": "REAL", "taxes_usd": "REAL",
    "discount_fcy": "REAL",
}
LINE_COLUMNS = {
    "discount_ids": "TEXT", "discount_usd": "REAL DEFAULT 0",
    "discount_fcy": "REAL DEFAULT 0", "discount_source": "TEXT",
}


def _norm_name(value: str) -> str:
    value = unicodedata.normalize("NFKD", value or "").encode("ascii", "ignore").decode().lower()
    value = value.split("(", 1)[0].split("（", 1)[0]
    return " ".join(value.strip().split())


# 用户确认的费率表。CRM 中已不存在的离职人员先保留手工规则，待绑定历史顾问 ID。
RULE_SEED = [
    ("Alex Kecha", .08, .08, 150, "EUR", ""),
    ("Ivan Blanco", .08, .08, 150, "EUR", ""),
    ("Adrien Pironet", .08, .08, 150, "EUR", ""),
    ("Kim Ravn", .08, .08, 150, "EUR", ""),
    ("Patrick Luthi", .08, .08, 150, "EUR", ""),
    ("Nathan Mooij", .08, .08, 150, "EUR", "合同至6月1日，已离职"),
    ("Gunter Wächtler", .08, .08, 0, "USD", ""),
    ("Bjorn Melhus", .07, .10, 150, "EUR", ""),
    ("Dante Caretti", .07, .10, 150, "EUR", ""),
    ("Michael Jentges", .08, .08, 150, "EUR", "已离职"),
    ("Paweł Palak", .08, .08, 150, "EUR", "2月已离职"),
    ("Eraz A", .05, .05, 0, "USD", "待绑定 CRM 销售顾问 ID"),
]


def init_finance_db(conn) -> None:
    for table, columns in (("orders", ORDER_COLUMNS), ("order_lines", LINE_COLUMNS)):
        existing = {r["name"] for r in conn.execute(f"PRAGMA table_info({table})")}
        for name, ddl in columns.items():
            if name not in existing:
                conn.execute(f"ALTER TABLE {table} ADD COLUMN {name} {ddl}")
    conn.executescript(FINANCE_SCHEMA)
    if conn.execute("SELECT COUNT(*) c FROM staff_rule").fetchone()["c"] == 0:
        staff_rows = conn.execute("SELECT staff_id,name FROM staff").fetchall()
        by_name = {_norm_name(r["name"]): r["staff_id"] for r in staff_rows}
        now = int(time.time() * 1000)
        for name, starter, reorder, fee, currency, note in RULE_SEED:
            staff_id = by_name.get(_norm_name(name), f"manual:{name}")
            conn.execute(
                "INSERT OR IGNORE INTO staff_rule(staff_id,staff_name,effective_from,starter_rate,"
                "reorder_rate,signing_fee,signing_fee_currency,settlement_currency,note,created_at) "
                "VALUES(?,?, '2020-01-01',?,?,?,?,?,?,?)",
                (staff_id, name, starter, reorder, fee, "EUR", currency, note, now))
    conn.execute(
        "UPDATE sku_rule SET commissionable=0,note='首包眼镜含 RF 并计佣；Reorder 不计佣' "
        "WHERE sku_key='99990006'")
    conn.commit()


def _ids(value: Any) -> list[str]:
    values = value if isinstance(value, list) else ([value] if value else [])
    return [str(v.get("_id")) for v in values if isinstance(v, dict) and v.get("_id") is not None]


def _raw(record: dict[str, Any]) -> str:
    return json.dumps(record, ensure_ascii=False)


def upsert_finance_record(conn, obj: str, r: dict[str, Any]) -> None:
    now = database.to_num(r.get("_updatedAt"))
    created = database.to_num(r.get("_createdAt"))
    raw = _raw(r)
    if obj == "order_details_discount":
        conn.execute(
            "INSERT INTO order_discount(discount_id,allocated_amount,usd_amount,fcy_amount,title,updated_at,raw) "
            "VALUES(?,?,?,?,?,?,?) ON CONFLICT(discount_id) DO UPDATE SET allocated_amount=excluded.allocated_amount,"
            "usd_amount=excluded.usd_amount,fcy_amount=excluded.fcy_amount,title=excluded.title,"
            "updated_at=excluded.updated_at,raw=excluded.raw",
            (str(r["_id"]), database.to_num(r.get("allocated_amount")), database.to_num(r.get("shop_money_amount")),
             database.to_num(r.get("presentment_money_amount")), r.get("title"), now, raw))
    elif obj == "payment_invoice":
        status = r.get("status")
        payment_status = {"option_b5a984e0a86": "paid", "option_5c8aca05eca": "partial",
                          "option_f6930531932": "cancelled"}.get(status, "pending")
        total = database.to_num(r.get("total_amount_1")) or database.to_num(r.get("total_amount")) or 0
        paid, outstanding = (total, 0) if payment_status == "paid" else ((0, total) if payment_status == "cancelled" else (None, None))
        conn.execute(
            "INSERT INTO payment_invoice(invoice_id,pi_no,order_ids,aftersales_ids,customer_id,currency,invoice_date,"
            "subtotal_amount,shipping_amount,discount_amount,tax_amount,total_amount,status,payment_status,paid_amount,"
            "outstanding_amount,created_at,updated_at,raw) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) "
            "ON CONFLICT(invoice_id) DO UPDATE SET pi_no=excluded.pi_no,order_ids=excluded.order_ids,"
            "aftersales_ids=excluded.aftersales_ids,customer_id=excluded.customer_id,currency=excluded.currency,"
            "invoice_date=excluded.invoice_date,subtotal_amount=excluded.subtotal_amount,shipping_amount=excluded.shipping_amount,"
            "discount_amount=excluded.discount_amount,tax_amount=excluded.tax_amount,total_amount=excluded.total_amount,"
            "status=excluded.status,payment_status=excluded.payment_status,paid_amount=excluded.paid_amount,"
            "outstanding_amount=excluded.outstanding_amount,created_at=excluded.created_at,updated_at=excluded.updated_at,raw=excluded.raw",
            (str(r["_id"]), r.get("pi_no"), json.dumps(_ids(r.get("order"))), json.dumps(_ids(r.get("after_sales_order"))),
             database.rel_id(r.get("customer")), r.get("currency"), r.get("invoice_date") or r.get("created_at"),
             database.to_num(r.get("subtotal_amount")), database.to_num(r.get("shipping_amount")),
             database.to_num(r.get("discount_amount")), database.to_num(r.get("tax_amount")), total,
             status, payment_status, paid, outstanding, created, now, raw))
    elif obj == "commercial_invoice":
        status = r.get("status")
        payment_status = {"option_6e504448bc4": "paid", "option_6bd33fb011b": "partial",
                          "option_22aeac6ec92": "cancelled"}.get(status, "pending")
        invoice_date = r.get("invoice_date")
        conn.execute(
            "INSERT INTO commercial_invoice(invoice_id,ci_no,order_id,aftersales_id,payment_invoice_id,customer_id,"
            "currency,invoice_date,subtotal_amount,shipping_amount,discount_amount,tax_amount,total_amount,status,"
            "payment_status,created_at,updated_at,raw) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) "
            "ON CONFLICT(invoice_id) DO UPDATE SET ci_no=excluded.ci_no,order_id=excluded.order_id,"
            "aftersales_id=excluded.aftersales_id,payment_invoice_id=excluded.payment_invoice_id,customer_id=excluded.customer_id,"
            "currency=excluded.currency,invoice_date=excluded.invoice_date,subtotal_amount=excluded.subtotal_amount,"
            "shipping_amount=excluded.shipping_amount,discount_amount=excluded.discount_amount,tax_amount=excluded.tax_amount,"
            "total_amount=excluded.total_amount,status=excluded.status,payment_status=excluded.payment_status,"
            "created_at=excluded.created_at,updated_at=excluded.updated_at,raw=excluded.raw",
            (str(r["_id"]), r.get("ci_no"), database.rel_id(r.get("order")), database.rel_id(r.get("lookup_e44665bb2bb")),
             database.rel_id(r.get("payment_invoice")), database.rel_id(r.get("customer")), r.get("currency"),
             str(invoice_date) if invoice_date is not None else None, database.to_num(r.get("subtotal_amount")),
             database.to_num(r.get("shipping_amount")), database.to_num(r.get("discount_amount")),
             database.to_num(r.get("tax_amount")), database.to_num(r.get("total_amount")), status,
             payment_status, created, now, raw))
    elif obj == "after_sales_order":
        conn.execute(
            "INSERT INTO after_sales(aftersales_id,as_no,order_id,customer_id,as_type,status,refund_status,"
            "refund_amount,currency,created_at,updated_at,raw) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) "
            "ON CONFLICT(aftersales_id) DO UPDATE SET as_no=excluded.as_no,order_id=excluded.order_id,"
            "customer_id=excluded.customer_id,as_type=excluded.as_type,status=excluded.status,refund_status=excluded.refund_status,"
            "refund_amount=excluded.refund_amount,currency=excluded.currency,created_at=excluded.created_at,"
            "updated_at=excluded.updated_at,raw=excluded.raw",
            (str(r["_id"]), r.get("as_id"), database.rel_id(r.get("order")), database.rel_id(r.get("customer")),
             r.get("as_type"), r.get("status"), r.get("refund_status"), database.to_num(r.get("refund")),
             r.get("currency_code") or r.get("currency_code_1"), created, now, raw))
    elif obj == "credit_note":
        conn.execute(
            "INSERT INTO credit_note(credit_note_id,cn_no,order_ids,customer_id,amount,used_amount,balance,status,"
            "currency,tax_amount,logistics_fee,created_at,updated_at,raw) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) "
            "ON CONFLICT(credit_note_id) DO UPDATE SET cn_no=excluded.cn_no,order_ids=excluded.order_ids,"
            "customer_id=excluded.customer_id,amount=excluded.amount,used_amount=excluded.used_amount,balance=excluded.balance,"
            "status=excluded.status,currency=excluded.currency,tax_amount=excluded.tax_amount,logistics_fee=excluded.logistics_fee,"
            "created_at=excluded.created_at,updated_at=excluded.updated_at,raw=excluded.raw",
            (str(r["_id"]), r.get("cn_no"), json.dumps(_ids(r.get("order_no"))), database.rel_id(r.get("customer")),
             database.to_num(r.get("amount")), database.to_num(r.get("used")), database.to_num(r.get("balance")),
             r.get("status"), r.get("currency_code"), database.to_num(r.get("tax_amount")),
             database.to_num(r.get("logistics_fee_deduction")), created, now, raw))
    elif obj == "refund_details":
        conn.execute(
            "INSERT INTO refund_detail(refund_id,credit_note_id,order_id,sku,description,unit_price,qty,refund_amount,"
            "created_at,updated_at,raw) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(refund_id) DO UPDATE SET "
            "credit_note_id=excluded.credit_note_id,order_id=excluded.order_id,sku=excluded.sku,description=excluded.description,"
            "unit_price=excluded.unit_price,qty=excluded.qty,refund_amount=excluded.refund_amount,created_at=excluded.created_at,"
            "updated_at=excluded.updated_at,raw=excluded.raw",
            (str(r["_id"]), database.rel_id(r.get("lookup_1e244ada11f")), database.rel_id(r.get("order_no")),
             r.get("sku"), r.get("description"), database.to_num(r.get("unit_price")), database.to_num(r.get("qty")),
             database.to_num(r.get("refund_amount")), created, now, raw))
    else:
        raise ValueError(f"unsupported finance object: {obj}")


def refresh_line_discounts(conn) -> None:
    """按订单行关联汇总折扣；接口更新后重复执行仍幂等。"""
    rows = conn.execute("SELECT line_id,discount_ids FROM order_lines").fetchall()
    discounts = {row["discount_id"]: row for row in conn.execute(
        "SELECT discount_id,usd_amount,fcy_amount FROM order_discount")}
    for row in rows:
        try:
            ids = json.loads(row["discount_ids"] or "[]")
        except json.JSONDecodeError:
            ids = []
        normalized_ids = []
        for value in ids:
            if isinstance(value, dict) and value.get("_id") is not None:
                normalized_ids.append(str(value["_id"]))
            elif value not in (None, ""):
                normalized_ids.append(str(value))
        allocations = [discounts.get(discount_id) for discount_id in dict.fromkeys(normalized_ids)]
        if any(allocation is None for allocation in allocations):
            usd = fcy = None
            source = "crm_line_allocation_missing"
        else:
            usd, fcy = (
                round(sum(a[field] for a in allocations), 6)
                if all(a[field] is not None for a in allocations) else None
                for field in ("usd_amount", "fcy_amount")
            )
            source = "crm_line_allocation" if allocations else "none"
        conn.execute("UPDATE order_lines SET discount_usd=?,discount_fcy=?,discount_source=? WHERE line_id=?",
                     (usd, fcy, source, row["line_id"]))
    conn.commit()


def audit(conn, entity_type: str, entity_id: str, action: str, old: Any, new: Any,
          operator: str = "财务", reason: str = "") -> None:
    conn.execute(
        "INSERT INTO finance_audit(entity_type,entity_id,action,old_value,new_value,operator,reason,created_at) "
        "VALUES(?,?,?,?,?,?,?,?)",
        (entity_type, str(entity_id), action, json.dumps(old, ensure_ascii=False),
         json.dumps(new, ensure_ascii=False), operator, reason, int(time.time() * 1000)))
