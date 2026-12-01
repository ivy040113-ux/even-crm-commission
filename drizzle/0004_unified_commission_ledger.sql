CREATE TABLE IF NOT EXISTS commission_ledger (
  commission_id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  staff_id TEXT NOT NULL,
  staff_name TEXT,
  order_kind TEXT,
  order_date INTEGER,
  currency TEXT,
  rule_version TEXT,
  base_amount REAL,
  commission_amount REAL,
  signing_fee REAL,
  signing_currency TEXT,
  payment_status TEXT,
  paid_at INTEGER,
  payable_month TEXT,
  settlement_amount REAL,
  settlement_currency TEXT,
  accrual_status TEXT NOT NULL DEFAULT 'pending',
  settlement_status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(order_id, staff_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS commission_ledger_staff ON commission_ledger(staff_id, payable_month);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS commission_accrual_entry (
  commission_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  period TEXT NOT NULL,
  amount REAL,
  currency TEXT,
  signing_fee REAL,
  signing_currency TEXT,
  issues TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(commission_id, source_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS commission_accrual_period ON commission_accrual_entry(period, commission_id);
