CREATE TABLE month_fx (
  period TEXT PRIMARY KEY,
  quote_date TEXT NOT NULL,
  quotes TEXT NOT NULL,
  revision INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
ALTER TABLE invoice_refresh ADD COLUMN run_fx_revision INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE invoice_refresh ADD COLUMN completed_fx_revision INTEGER NOT NULL DEFAULT 0;
