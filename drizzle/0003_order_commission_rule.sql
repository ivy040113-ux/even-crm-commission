CREATE TABLE order_commission_rule (
  order_id TEXT NOT NULL,
  staff_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  order_date INTEGER,
  data TEXT NOT NULL,
  calculated_at INTEGER NOT NULL,
  PRIMARY KEY (order_id, staff_id, version_id)
);
