"""SQLite 存储层：建表、upsert、查询与取值兼容工具。"""
from __future__ import annotations

import json
import sqlite3
import threading
import time
from contextlib import closing
from typing import Any

from . import config

_LOCK = threading.RLock()


def connect() -> sqlite3.Connection:
    conn = sqlite3.connect(str(config.DB_PATH), check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA foreign_keys=ON;")
    return conn


# ---------- 取值兼容（测试库大量 null / 字符串数字 / 关联对象） ----------
def rel_id(value: Any) -> str | None:
    """关联字段：单关联 {'_id':..}、多关联 [{'_id':..}]，统一取首个 _id。"""
    if isinstance(value, dict):
        vid = value.get("_id")
        return str(vid) if vid is not None else None
    if isinstance(value, list) and value and isinstance(value[0], dict):
        vid = value[0].get("_id")
        return str(vid) if vid is not None else None
    if value not in (None, ""):
        return str(value)
    return None


def to_num(value: Any) -> float | None:
    if value is None or value == "":
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def to_int(value: Any) -> int | None:
    n = to_num(value)
    return int(n) if n is not None else None


def to_text(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, (dict, list)):
        return json.dumps(value, ensure_ascii=False)
    return str(value)


SCHEMA = """
CREATE TABLE IF NOT EXISTS raw_object (
  object     TEXT NOT NULL,
  record_id  TEXT NOT NULL,
  payload    TEXT NOT NULL,
  updated_at INTEGER,
  synced_at  INTEGER NOT NULL,
  PRIMARY KEY (object, record_id)
);

CREATE TABLE IF NOT EXISTS sync_state (
  object       TEXT PRIMARY KEY,
  watermark    INTEGER,
  last_sync_at INTEGER
);

CREATE TABLE IF NOT EXISTS sync_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  object      TEXT,
  started_at  INTEGER,
  finished_at INTEGER,
  pulled      INTEGER DEFAULT 0,
  status      TEXT,
  message     TEXT
);

CREATE TABLE IF NOT EXISTS orders (
  order_id TEXT PRIMARY KEY,
  name TEXT, shopify_id TEXT, customer_id TEXT,
  financial_status TEXT, fulfillment_status TEXT, order_type TEXT,
  total_fcy REAL, total_usd REAL, subtotal_usd REAL, discount_usd REAL,
  glasses_total REAL, ring_total REAL, customer_order_count INTEGER,
  created_at INTEGER, updated_at INTEGER,
  email TEXT, country TEXT, entity TEXT, currency TEXT, raw TEXT
);

CREATE TABLE IF NOT EXISTS lookup_dict (
  object     TEXT NOT NULL,
  record_id  TEXT NOT NULL,
  name       TEXT,
  PRIMARY KEY (object, record_id)
);

CREATE TABLE IF NOT EXISTS order_lines (
  line_id TEXT PRIMARY KEY,
  order_id TEXT, sku TEXT, title TEXT,
  qty REAL, price_fcy REAL, price_usd REAL, line_total_fcy REAL,
  invoiced_qty REAL, remaining_invoice_qty REAL,
  fulfillment_status TEXT, consultant_id TEXT, customer_id TEXT,
  glasses_qty REAL, ring_qty REAL,
  plain_light TEXT, refraction TEXT, progressive TEXT, color TEXT,
  order_date TEXT, updated_at INTEGER, raw TEXT
);
CREATE INDEX IF NOT EXISTS idx_lines_order ON order_lines(order_id);
CREATE INDEX IF NOT EXISTS idx_lines_sku ON order_lines(sku);
CREATE INDEX IF NOT EXISTS idx_lines_staff ON order_lines(consultant_id);

CREATE TABLE IF NOT EXISTS staff (
  staff_id TEXT PRIMARY KEY,
  name TEXT, agent_id TEXT, type TEXT, status TEXT,
  starter_rate REAL, reorder_rate REAL,
  countries TEXT, updated_at INTEGER, raw TEXT
);

CREATE TABLE IF NOT EXISTS customers (
  customer_id TEXT PRIMARY KEY,
  name TEXT, client_id TEXT, consultant_id TEXT,
  order_count INTEGER, generation_carried TEXT, display_kit TEXT,
  reorder REAL, updated_at INTEGER, raw TEXT
);

CREATE TABLE IF NOT EXISTS sku_rule (
  sku_key       TEXT PRIMARY KEY,   -- 精确 SKU 或前缀（前缀以 prefix: 开头）
  match_type    TEXT NOT NULL,      -- exact / prefix
  category      TEXT,
  commissionable INTEGER NOT NULL DEFAULT 0,
  kit_role      TEXT,               -- main / reserved_frame / gift / prop / sizing_kit / unknown
  note          TEXT
);

CREATE TABLE IF NOT EXISTS commission_run (
  run_id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  currency TEXT,
  line_count INTEGER, commission_total REAL,
  unknown_count INTEGER, exception_count INTEGER,
  note TEXT
);

CREATE TABLE IF NOT EXISTS commission_result (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL,
  order_id TEXT, line_id TEXT, sku TEXT,
  staff_id TEXT, staff_name TEXT, customer_id TEXT,
  category TEXT, kit_role TEXT, is_first_pack INTEGER,
  qty REAL, amount REAL, rate REAL, commission REAL,
  currency TEXT, status TEXT, reason TEXT,
  UNIQUE(run_id, line_id)
);
CREATE INDEX IF NOT EXISTS idx_cr_run ON commission_result(run_id);
CREATE INDEX IF NOT EXISTS idx_cr_staff ON commission_result(staff_id);
"""

# 首包/BOM 规则种子（精确优先，其次前缀）。可在管理台维护。
SEED_RULES = [
    # 精确 SKU
    ("99990006", "exact", "备用框 Reserved Frame", 0, "reserved_frame", "首包按确认口径计入；Reorder 不计。4+6 计 6 / 4+11+1 计 11"),
    ("99990003", "exact", "赠品 Gift", 0, "gift", "仅 4+11+1 套装含 1，不计佣"),
    ("30510088", "exact", "Dummy Kit", 0, "prop", "陈列道具，不计佣"),
    ("30510054", "exact", "VM Display", 0, "prop", "陈列道具，不计佣"),
    ("B210K1OXXX", "exact", "Sizing Kit 试戴", 0, "sizing_kit", "试戴套，不计佣"),
    ("30510131", "exact", "折页", 0, "prop", "物料，不计佣"),
    ("30510134", "exact", "折页", 0, "prop", "物料，不计佣"),
    ("30130002", "exact", "G2 Poster 海报", 0, "prop", "待归类，默认不计佣入异常复核"),
    # 前缀规则
    ("prefix:S200M1", "prefix", "眼镜 Even G2", 1, "main", "计佣主品（眼镜）"),
    ("prefix:S200P1", "prefix", "夹片 Clip & Pouch", 1, "main", "计佣主品（夹片）"),
    ("prefix:B210M1", "prefix", "戒指 R1", 1, "main", "计佣主品（戒指，含 M16/M18 变体）"),
    ("prefix:S200C1", "prefix", "G2 眼镜盒", 0, "accessory", "库存表：Even G2A/G2B Case，配件默认不计佣"),
    ("prefix:B210K1", "prefix", "试戴 Sizing Kit", 0, "sizing_kit", "道具，不计佣"),
    ("prefix:3051", "prefix", "陈列道具 3051", 0, "prop", "Dummy/VM/折页等，不计佣"),
    ("prefix:3013", "prefix", "海报/道具 3013", 0, "prop", "不计佣"),
    ("prefix:9999", "prefix", "备用框/赠品 9999", 0, "reserved_frame", "套装标记或剔除，不计佣"),
    # ---- 以下规则包来自库存表 inventory_export_1.csv（Shopify 库存导出，按 Title 归类）----
    # G1 眼镜主品；10110013 为 G1 眼镜盒（配件）
    ("prefix:1011", "prefix", "眼镜 Even G1", 1, "main", "库存表：Even G1 A/B，计佣主品（眼镜，费率沿用 G2 口径待确认）"),
    ("10110013", "exact", "G1 眼镜盒", 0, "accessory", "库存表：Even G1 Case，配件不计佣"),
    # G1 夹片主品；1021 其余为陈列道具（VM Stand/Logo Block/Poster/Dummy/Display Unit 等）
    ("10210005", "exact", "夹片 Even G1", 1, "main", "库存表：Even G1 Clip A，计佣主品（夹片）"),
    ("10210006", "exact", "夹片 Even G1", 1, "main", "库存表：Even G1 Clip A，计佣主品（夹片）"),
    ("10210007", "exact", "夹片 Even G1", 1, "main", "库存表：Even G1 Clip A，计佣主品（夹片）"),
    ("10210020", "exact", "夹片 Even G1", 1, "main", "库存表：Even G1 Clip B，计佣主品（夹片）"),
    ("10210023", "exact", "夹片 Even G1", 1, "main", "库存表：Even G1 Clip B，计佣主品（夹片）"),
    ("10210025", "exact", "夹片包 Even G1", 1, "main", "库存表：Even G1 Clip Pouch，按夹片主品计佣（口径待确认）"),
    ("prefix:1021", "prefix", "陈列道具 1021", 0, "prop", "库存表：VM Stand/Logo Block/海报/Dummy Kit/Fitting Card 等，不计佣"),
    # 1020 陈列道具；两个 Even Gift 为赠品
    ("prefix:1020", "prefix", "陈列道具 1020", 0, "prop", "库存表：Graphic Panel/VM Display Accessories，不计佣"),
    ("10200016", "exact", "赠品（购物袋）", 0, "gift", "库存表：Even Gift - Shopping Bag - L，不计佣"),
    ("10200017", "exact", "赠品（清洁布）", 0, "gift", "库存表：Even Gift - Cleaning Cloth，不计佣"),
    # 售后备件/配件，不计佣
    ("prefix:2021", "prefix", "售后配件（数据线）", 0, "accessory", "库存表：数据线，不计佣"),
    ("prefix:2062", "prefix", "售后配件（鼻托支架）", 0, "accessory", "库存表：G2 A/B 鼻托支架，不计佣"),
    ("prefix:2071", "prefix", "售后配件（鼻托/镜腿脚套）", 0, "accessory", "库存表：鼻托托叶/镜腿脚套，不计佣"),
    ("prefix:3042", "prefix", "配件（数据线/眼镜布）", 0, "accessory", "库存表：数据线/眼镜布，不计佣"),
    ("30510041", "exact", "售后配件（G2 鼻托）", 0, "accessory", "库存表：Nose Pads (G2)，不计佣"),
    # 包装与印刷物料，不计佣
    ("prefix:3011", "prefix", "包装物料（贴纸）", 0, "material", "库存表：彩盒/物流箱/认证贴纸，不计佣"),
    ("prefix:3012", "prefix", "包装物料（贴纸/说明书）", 0, "material", "库存表：型号贴纸/快速指引/保修卡/Brochure 等，不计佣"),
    ("prefix:3021", "prefix", "包装物料（彩盒/运输箱）", 0, "material", "库存表：彩盒/物流箱/运输箱，不计佣"),
    ("prefix:3030", "prefix", "包装物料（配件盒）", 0, "material", "库存表：G2 Case-配件盒，不计佣"),
    ("prefix:3031", "prefix", "包装物料（自粘袋）", 0, "material", "库存表：数据线 CPE 自粘袋，不计佣"),
    ("prefix:3036", "prefix", "包装物料（内托）", 0, "material", "库存表：彩盒内托/上托/线托，不计佣"),
    ("prefix:3037", "prefix", "包装物料（保护膜）", 0, "material", "库存表：硫酸纸保护膜，不计佣"),
    # R1 充电器 / G2 镜腿套（配件，不计佣）
    ("prefix:B210C1", "prefix", "R1 充电器", 0, "accessory", "库存表：Even R1 Charger，配件不计佣"),
    ("prefix:S200E5", "prefix", "G2 镜腿套", 0, "accessory", "库存表：Even G2 Temple Sleeves，配件不计佣"),
    # 99990004 是陈列道具，精确覆盖 9999 前缀，避免被误判为备用框影响套装检测
    ("99990004", "exact", "Display Unit 2.0 陈列道具", 0, "prop", "库存表：Display Unit 2.0，不计佣"),
]


def init_db() -> None:
    with _LOCK, closing(connect()) as conn:
        conn.executescript(SCHEMA)
        # 老库迁移：订单补充 邮箱/国家/签约主体/币种 列
        existing = {r["name"] for r in conn.execute("PRAGMA table_info(orders)")}
        for col in ("email", "country", "entity", "currency"):
            if col not in existing:
                conn.execute(f"ALTER TABLE orders ADD COLUMN {col} TEXT")
        for key, match_type, category, commissionable, role, note in SEED_RULES:
            conn.execute(
                "INSERT OR IGNORE INTO sku_rule(sku_key,match_type,category,commissionable,kit_role,note) "
                "VALUES(?,?,?,?,?,?)", (key, match_type, category, commissionable, role, note))
        from .finance_db import init_finance_db
        init_finance_db(conn)
        conn.commit()


# ---------- 原始 + 抽取写入 ----------
def upsert_raw(conn: sqlite3.Connection, obj: str, record: dict, updated_at: int | None) -> None:
    conn.execute(
        "INSERT INTO raw_object(object,record_id,payload,updated_at,synced_at) VALUES(?,?,?,?,?) "
        "ON CONFLICT(object,record_id) DO UPDATE SET payload=excluded.payload, "
        "updated_at=excluded.updated_at, synced_at=excluded.synced_at",
        (obj, str(record["_id"]), json.dumps(record, ensure_ascii=False),
         updated_at, int(time.time() * 1000)))


def dict_name(conn: sqlite3.Connection, obj: str, ref: Any) -> str | None:
    """把 lookup/referenceField 的 _id 解析成字典显示名（country/sales_entity/currency）。"""
    rid = rel_id(ref)
    if not rid:
        return None
    row = conn.execute("SELECT name FROM lookup_dict WHERE object=? AND record_id=?",
                       (obj, rid)).fetchone()
    return row["name"] if row else None


def upsert_dict(conn: sqlite3.Connection, obj: str, record_id: str, name: str | None) -> None:
    conn.execute(
        "INSERT INTO lookup_dict(object,record_id,name) VALUES(?,?,?) "
        "ON CONFLICT(object,record_id) DO UPDATE SET name=excluded.name",
        (obj, record_id, name))


def upsert_order(conn: sqlite3.Connection, r: dict) -> None:
    conn.execute(
        """INSERT INTO orders(order_id,name,shopify_id,customer_id,financial_status,fulfillment_status,
             order_type,total_fcy,total_usd,subtotal_usd,discount_usd,glasses_total,ring_total,
             customer_order_count,created_at,updated_at,email,country,entity,currency,raw,
             paid_at,subtotal_fcy,shipping_fcy,shipping_usd,taxes_fcy,taxes_usd,discount_fcy)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(order_id) DO UPDATE SET
             name=excluded.name,shopify_id=excluded.shopify_id,customer_id=excluded.customer_id,
             financial_status=excluded.financial_status,fulfillment_status=excluded.fulfillment_status,
             order_type=excluded.order_type,total_fcy=excluded.total_fcy,total_usd=excluded.total_usd,
             subtotal_usd=excluded.subtotal_usd,discount_usd=excluded.discount_usd,
             glasses_total=excluded.glasses_total,ring_total=excluded.ring_total,
             customer_order_count=excluded.customer_order_count,
             created_at=excluded.created_at,updated_at=excluded.updated_at,
             email=excluded.email,country=excluded.country,entity=excluded.entity,
             currency=excluded.currency,raw=excluded.raw,paid_at=excluded.paid_at,
             subtotal_fcy=excluded.subtotal_fcy,shipping_fcy=excluded.shipping_fcy,
             shipping_usd=excluded.shipping_usd,taxes_fcy=excluded.taxes_fcy,taxes_usd=excluded.taxes_usd,
             discount_fcy=excluded.discount_fcy""",
        (str(r.get("_id")), to_text(r.get("name")), to_text(r.get("shopify_id")), rel_id(r.get("customer")),
         to_text(r.get("financial_status_1")), to_text(r.get("fulfil_lment_status")), to_text(r.get("order_type")),
         to_num(r.get("total_fcy")), to_num(r.get("total_usd")), to_num(r.get("subtotal_usd")),
         to_num(r.get("discount_amount_usd")), to_num(r.get("glasses_total")), to_num(r.get("ring_total_count")),
         to_int(r.get("customer_order_count")), to_num(r.get("created_time")), to_num(r.get("_updatedAt")),
         to_text(r.get("email")), dict_name(conn, "country", r.get("customer_country")),
         dict_name(conn, "sales_entity", r.get("sales_entity")),
         dict_name(conn, "currency", r.get("total_currency_fcy_1")),
         json.dumps(r, ensure_ascii=False), to_num(r.get("paid_at")), to_num(r.get("subtotal_fcy")),
         to_num(r.get("shipping_fcy")), to_num(r.get("shipping_usd")), to_num(r.get("taxes_fcy")),
         to_num(r.get("taxes_usd")), to_num(r.get("discount_amount_fcy"))))


def upsert_line(conn: sqlite3.Connection, r: dict) -> None:
    discount_ids = r.get("lookup_8e2853ef075") or []
    if isinstance(discount_ids, dict):
        discount_ids = [discount_ids]
    discount_ids = [str(x.get("_id")) for x in discount_ids if isinstance(x, dict) and x.get("_id") is not None]
    conn.execute(
        """INSERT INTO order_lines(line_id,order_id,sku,title,qty,price_fcy,price_usd,line_total_fcy,
           invoiced_qty,remaining_invoice_qty,fulfillment_status,consultant_id,customer_id,glasses_qty,
           ring_qty,plain_light,refraction,progressive,color,order_date,updated_at,raw,discount_ids)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(line_id) DO UPDATE SET order_id=excluded.order_id,sku=excluded.sku,title=excluded.title,
           qty=excluded.qty,price_fcy=excluded.price_fcy,price_usd=excluded.price_usd,line_total_fcy=excluded.line_total_fcy,
           invoiced_qty=excluded.invoiced_qty,remaining_invoice_qty=excluded.remaining_invoice_qty,
           fulfillment_status=excluded.fulfillment_status,consultant_id=excluded.consultant_id,customer_id=excluded.customer_id,
           glasses_qty=excluded.glasses_qty,ring_qty=excluded.ring_qty,plain_light=excluded.plain_light,
           refraction=excluded.refraction,progressive=excluded.progressive,color=excluded.color,
           order_date=excluded.order_date,updated_at=excluded.updated_at,raw=excluded.raw,discount_ids=excluded.discount_ids""",
        (str(r.get("_id")), rel_id(r.get("order")), to_text(r.get("lineitem_sku")), to_text(r.get("lineitem_title")),
         to_num(r.get("lineitem_quantity")), to_num(r.get("lineitem_price_fcy")), to_num(r.get("lineitem_price_usd")),
         to_num(r.get("formula_c18cb5234f3")), to_num(r.get("invoiced_quantity")),
         to_num(r.get("formula_a679efdeb89")), to_text(r.get("fulfillment_status_1")),
         rel_id(r.get("sales_consultant")), rel_id(r.get("customer")),
         to_num(r.get("glasses_quantity")), to_num(r.get("ring_count")),
         to_text(r.get("plain_light")), to_text(r.get("refraction")), to_text(r.get("progressive_process")),
         to_text(r.get("color_glasses")), to_text(r.get("order_date")), to_num(r.get("_updatedAt")),
         json.dumps(r, ensure_ascii=False), json.dumps(discount_ids)))


def upsert_staff(conn: sqlite3.Connection, r: dict) -> None:
    conn.execute(
        "INSERT INTO staff VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(staff_id) DO UPDATE SET "
        "name=excluded.name,agent_id=excluded.agent_id,type=excluded.type,status=excluded.status,"
        "starter_rate=excluded.starter_rate,reorder_rate=excluded.reorder_rate,countries=excluded.countries,"
        "updated_at=excluded.updated_at,raw=excluded.raw",
        (str(r.get("_id")), to_text(r.get("sales_agent")), to_text(r.get("agent_id")),
         to_text(r.get("type")), to_text(r.get("status")), to_num(r.get("starter_kit_commission")),
         to_num(r.get("reorder_commission")), to_text(r.get("countries")), to_num(r.get("_updatedAt")),
         json.dumps(r, ensure_ascii=False)))


def upsert_customer(conn: sqlite3.Connection, r: dict) -> None:
    conn.execute(
        "INSERT INTO customers VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(customer_id) DO UPDATE SET "
        "name=excluded.name,client_id=excluded.client_id,consultant_id=excluded.consultant_id,"
        "order_count=excluded.order_count,generation_carried=excluded.generation_carried,"
        "display_kit=excluded.display_kit,reorder=excluded.reorder,updated_at=excluded.updated_at,raw=excluded.raw",
        (str(r.get("_id")), to_text(r.get("client_name")), to_text(r.get("client_id")),
         rel_id(r.get("sales_consultant")), to_int(r.get("customer_order_count")),
         to_text(r.get("generation_carried")), to_text(r.get("display_kit")), to_num(r.get("reorder")),
         to_num(r.get("_updatedAt")), json.dumps(r, ensure_ascii=False)))


def set_watermark(conn: sqlite3.Connection, obj: str, watermark: int | None) -> None:
    conn.execute(
        "INSERT INTO sync_state(object,watermark,last_sync_at) VALUES(?,?,?) "
        "ON CONFLICT(object) DO UPDATE SET watermark=excluded.watermark,last_sync_at=excluded.last_sync_at",
        (obj, watermark, int(time.time() * 1000)))


def write_log(conn: sqlite3.Connection, obj: str, started: int, pulled: int,
              status: str, message: str = "") -> None:
    conn.execute(
        "INSERT INTO sync_log(object,started_at,finished_at,pulled,status,message) VALUES(?,?,?,?,?,?)",
        (obj, started, int(time.time() * 1000), pulled, status, message))
