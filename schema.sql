-- Sri Lankan Food Ordering — D1 schema.
-- One ordering page per vendor; a second vendor (e.g. Grandma Menu) is just
-- another row in `vendors` with its own menus, dishes and packs.
-- Run with: python3 d1-apply.py <db-id> schema.sql

CREATE TABLE IF NOT EXISTS vendors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  tagline TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  etransfer_email TEXT NOT NULL DEFAULT '',
  delivery_area TEXT NOT NULL DEFAULT '',
  delivery_radius_km INTEGER,
  delivery_center TEXT,
  logo_b64 TEXT,
  ordering_paused INTEGER NOT NULL DEFAULT 0,
  pin_hash TEXT,
  email TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Vendor sign-in sessions: the session token itself is never stored —
-- only its SHA-256 hash. The token lives in an HttpOnly Secure cookie
-- (30 days) set on PIN or magic-link sign-in.
CREATE TABLE IF NOT EXISTS vendor_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  vendor_id INTEGER NOT NULL REFERENCES vendors(id),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Magic-link tokens: random, single-use, 15-minute expiry. Only the
-- SHA-256 hash is stored; the token itself is emailed to the vendor.
CREATE TABLE IF NOT EXISTS vendor_magic_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  vendor_id INTEGER NOT NULL REFERENCES vendors(id),
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Admin sessions: SHA-256 hashes of admin session tokens (30-day
-- HttpOnly Secure cookies). The admin PIN itself is a Worker secret
-- (ADMIN_PIN) — never stored in the database or the code.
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

CREATE TABLE IF NOT EXISTS menus (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  vendor_id INTEGER NOT NULL REFERENCES vendors(id),
  label TEXT NOT NULL,
  menu_date TEXT NOT NULL,
  deadline_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  image_b64 TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS dishes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  menu_id INTEGER NOT NULL REFERENCES menus(id),
  name TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'curry',
  is_halal INTEGER NOT NULL DEFAULT 0,
  price_cents INTEGER,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS packs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  menu_id INTEGER NOT NULL REFERENCES menus(id),
  name TEXT NOT NULL,
  dish_count INTEGER NOT NULL,
  price_cents INTEGER NOT NULL,
  freebies TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_number TEXT NOT NULL UNIQUE,
  vendor_id INTEGER NOT NULL REFERENCES vendors(id),
  menu_id INTEGER NOT NULL REFERENCES menus(id),
  pack_id INTEGER NOT NULL REFERENCES packs(id),
  customer_name TEXT NOT NULL,
  customer_phone TEXT NOT NULL,
  address TEXT NOT NULL,
  postal_code TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  delivery_in_zone INTEGER NOT NULL DEFAULT 1,
  total_cents INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'awaiting_payment',
  -- Two independent tracks (2026-12-10). `status` is kept for backward
  -- compatibility and is derived from these two columns.
  payment_status TEXT NOT NULL DEFAULT 'awaiting_payment' CHECK (payment_status IN ('awaiting_payment','paid','refunded','cancelled')),
  fulfilment_status TEXT NOT NULL DEFAULT 'received' CHECK (fulfilment_status IN ('received','preparing','ready','delivered','picked_up','cancelled')),
  is_example INTEGER NOT NULL DEFAULT 0,
  fulfilment TEXT NOT NULL DEFAULT 'delivery',
  payment_method TEXT NOT NULL DEFAULT 'etransfer',
  whatsapp_status TEXT NOT NULL DEFAULT 'not_configured',
  whatsapp_message_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS order_dishes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  dish_id INTEGER,
  dish_name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'curry'
);

CREATE INDEX IF NOT EXISTS idx_menus_vendor ON menus(vendor_id, status);
CREATE INDEX IF NOT EXISTS idx_dishes_menu ON dishes(menu_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_packs_menu ON packs(menu_id);
CREATE INDEX IF NOT EXISTS idx_orders_vendor ON orders(vendor_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_order_dishes_order ON order_dishes(order_id);
