CREATE TABLE IF NOT EXISTS app_account (
  email TEXT PRIMARY KEY, password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('admin','finance')),
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS app_session (
  token_hash TEXT PRIMARY KEY, email TEXT NOT NULL REFERENCES app_account(email),
  expires_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS app_session_email ON app_session(email);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS app_session_expiry ON app_session(expires_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS login_attempt (
  bucket TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS login_attempt_expiry ON login_attempt(expires_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS system_event (
  id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL,
  action TEXT NOT NULL, actor TEXT, target TEXT, result TEXT NOT NULL
);
