CREATE TABLE rule (kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(kind,id));
--> statement-breakpoint
CREATE TABLE audit (id INTEGER PRIMARY KEY AUTOINCREMENT, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, action TEXT NOT NULL, actor TEXT NOT NULL, detail TEXT NOT NULL, created_at INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE job (id TEXT PRIMARY KEY, period TEXT NOT NULL, status TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, ids TEXT NOT NULL, actor TEXT NOT NULL, created_at INTEGER NOT NULL, config TEXT NOT NULL, lease TEXT, lease_until INTEGER NOT NULL DEFAULT 0, error TEXT);
--> statement-breakpoint
CREATE UNIQUE INDEX job_active_period ON job(period) WHERE status IN ('pending','running');
--> statement-breakpoint
CREATE TABLE job_item (job_id TEXT NOT NULL, order_id TEXT NOT NULL, staff_id TEXT NOT NULL, eligible INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(job_id,order_id,staff_id));
--> statement-breakpoint
CREATE INDEX job_item_staff ON job_item(job_id,staff_id,eligible);
--> statement-breakpoint
CREATE TABLE batch (batch_id INTEGER PRIMARY KEY AUTOINCREMENT, period TEXT NOT NULL, staff_id TEXT NOT NULL, status TEXT NOT NULL, job_id TEXT NOT NULL, currency TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(period,staff_id));
--> statement-breakpoint
CREATE TABLE adjustment (adjustment_id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT NOT NULL, staff_id TEXT NOT NULL, event_month TEXT NOT NULL, currency TEXT NOT NULL, amount REAL NOT NULL, remaining_amount REAL NOT NULL CHECK(remaining_amount >= 0), data TEXT NOT NULL, refund_key TEXT UNIQUE);
--> statement-breakpoint
CREATE INDEX adjustment_staff ON adjustment(staff_id,event_month);
--> statement-breakpoint
CREATE TABLE allocation (batch_id INTEGER NOT NULL, adjustment_id INTEGER NOT NULL, amount REAL NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(batch_id,adjustment_id));
