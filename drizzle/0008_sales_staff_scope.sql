ALTER TABLE invoice_refresh ADD COLUMN run_policy_version INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE invoice_refresh ADD COLUMN completed_policy_version INTEGER NOT NULL DEFAULT 0;
