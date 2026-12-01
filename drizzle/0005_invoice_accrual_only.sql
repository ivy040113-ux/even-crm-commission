CREATE TABLE IF NOT EXISTS invoice_commission_entry (
  entry_id TEXT PRIMARY KEY,
  entry_kind TEXT NOT NULL CHECK(entry_kind IN ('ci','refund','signing_reversal')),
  period TEXT NOT NULL,
  occurred_at INTEGER,
  source_id TEXT NOT NULL,
  commission_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_name TEXT,
  ci_id TEXT,
  ci_no TEXT,
  staff_id TEXT NOT NULL,
  staff_name TEXT,
  order_kind TEXT,
  order_date INTEGER,
  currency TEXT,
  base_amount REAL,
  rate REAL,
  commission_amount REAL,
  signing_fee REAL,
  signing_currency TEXT,
  rule_version TEXT,
  issues TEXT NOT NULL DEFAULT '[]',
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS invoice_entry_period_staff ON invoice_commission_entry(period,staff_id,entry_kind);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS invoice_entry_order ON invoice_commission_entry(order_id,entry_kind);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS invoice_entry_commission ON invoice_commission_entry(commission_id,period);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS invoice_entry_issues ON invoice_commission_entry(period,issues);
