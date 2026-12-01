CREATE TABLE IF NOT EXISTS invoice_refresh (
  period TEXT PRIMARY KEY,
  run_id TEXT,
  offset INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER NOT NULL DEFAULT 0,
  run_revision INTEGER NOT NULL DEFAULT 0,
  completed_revision INTEGER,
  refreshed_at INTEGER
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS invoice_refresh_page (
  period TEXT NOT NULL,
  run_id TEXT NOT NULL,
  offset INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (period,run_id,offset)
);
