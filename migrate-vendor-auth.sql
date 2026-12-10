-- Vendor authentication — migration for the live D1 database.
-- Run once with: python3 d1-apply.py <db-id> migrate-vendor-auth.sql
-- (schema.sql already includes these columns/tables for fresh deploys.)
-- vendors.pin_hash: salted SHA-256 of the vendor's 6-digit PIN, stored as
-- "salt$hash" (salt is 16 random hex chars). The PIN itself is never stored.
-- vendors.email: the vendor's email for magic-link sign-in (nullable;
-- Ambula's is not on file yet, so magic link is unavailable for them
-- until Prishan provides it — PIN works immediately).
-- vendors.active: 1 = taking orders, 0 = deactivated by the admin
-- (past orders are kept; the vendor can no longer sign in or sell).
-- vendor_sessions: SHA-256 hashes of session tokens (30-day HttpOnly
-- Secure cookies set on PIN or magic-link sign-in).
-- vendor_magic_links: SHA-256 hashes of one-time tokens (15-minute
-- expiry, single use) emailed via Resend.
-- admin_sessions: SHA-256 hashes of admin session tokens (30-day
-- HttpOnly Secure cookies). The admin PIN itself is a Worker secret
-- (ADMIN_PIN) — never stored in the database or the code.

ALTER TABLE vendors ADD COLUMN pin_hash TEXT;
ALTER TABLE vendors ADD COLUMN email TEXT;
ALTER TABLE vendors ADD COLUMN active INTEGER NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS vendor_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  vendor_id INTEGER NOT NULL REFERENCES vendors(id),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS vendor_magic_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  vendor_id INTEGER NOT NULL REFERENCES vendors(id),
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS admin_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Audit log: every admin action, whether via MCP or the web admin page.
-- actor is "mcp" or "admin-web". details is JSON — never put secrets
-- (PINs, tokens, magic-link tokens) in it.
CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id INTEGER,
  details TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(id DESC);
