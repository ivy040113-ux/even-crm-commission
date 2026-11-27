CREATE TABLE preview_month (
  period TEXT PRIMARY KEY,
  phase TEXT NOT NULL DEFAULT 'scan',
  scan_key TEXT NOT NULL DEFAULT '',
  scanned INTEGER NOT NULL DEFAULT 0,
  expected INTEGER,
  version INTEGER NOT NULL DEFAULT 0,
  refreshed_at INTEGER,
  summary TEXT,
  error TEXT,
  retry_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE preview_queue (period TEXT NOT NULL, order_id TEXT NOT NULL, PRIMARY KEY(period,order_id));
--> statement-breakpoint
CREATE TABLE preview_order (
  period TEXT NOT NULL, order_id TEXT NOT NULL, order_name TEXT, customer_id TEXT,
  paid_at INTEGER, order_date INTEGER, kind TEXT, issues TEXT NOT NULL,
  PRIMARY KEY(period,order_id)
);
--> statement-breakpoint
CREATE INDEX preview_order_customer ON preview_order(customer_id);
--> statement-breakpoint
CREATE INDEX preview_order_id ON preview_order(order_id);
--> statement-breakpoint
CREATE TABLE preview_item (
  period TEXT NOT NULL, order_id TEXT NOT NULL, staff_id TEXT NOT NULL, currency TEXT, eligible INTEGER NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY(period,order_id,staff_id)
);
--> statement-breakpoint
CREATE INDEX preview_item_staff ON preview_item(period,staff_id,eligible);
--> statement-breakpoint
CREATE TABLE preview_link (kind TEXT NOT NULL, source_id TEXT NOT NULL, period TEXT NOT NULL, order_id TEXT NOT NULL,
  PRIMARY KEY(kind,source_id,period,order_id));
--> statement-breakpoint
CREATE INDEX preview_link_order ON preview_link(period,order_id);
--> statement-breakpoint
CREATE TABLE preview_customer (id TEXT PRIMARY KEY, first_id TEXT NOT NULL, first_date INTEGER, checked_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE preview_feed (kind TEXT PRIMARY KEY, through_at INTEGER NOT NULL, range_end INTEGER, offset INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER NOT NULL DEFAULT 0);
--> statement-breakpoint
CREATE TABLE preview_control (id TEXT PRIMARY KEY, value TEXT NOT NULL);
--> statement-breakpoint
CREATE TABLE preview_lease (id TEXT PRIMARY KEY, token TEXT NOT NULL, until_at INTEGER NOT NULL);
