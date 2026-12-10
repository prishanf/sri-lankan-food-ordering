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
  ordering_paused INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS menus (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  vendor_id INTEGER NOT NULL REFERENCES vendors(id),
  label TEXT NOT NULL,
  menu_date TEXT NOT NULL,
  deadline_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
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
