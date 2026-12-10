-- Sri Lankan Food Ordering — seed data: Ambula, Friday Special 11 Dec 2026.
-- Run with: python3 d1-apply.py <db-id> seed.sql
-- (Run after schema.sql. Re-running is safe: INSERT OR IGNORE.)
--
-- PLACEHOLDER: the vendor's real e-transfer email is not on the flyer.
-- `etransfer_email` is 'vendor-etransfer@example.com' — replace it with the
-- vendor's real address (via the Vendor tab or MCP update) before taking
-- real orders. The app shows a "placeholder" badge while it ends in
-- @example.com.

INSERT OR IGNORE INTO vendors
  (id, slug, name, tagline, phone, etransfer_email, delivery_area, delivery_radius_km, delivery_center, ordering_paused)
VALUES
  (1, 'ambula', 'Ambula', 'The Taste of Ceylon Authentic Food', '778-834-4261',
   'vendor-etransfer@example.com',
   'Free delivery within 15 km of Ross Park, Vancouver', 15, 'Ross Park, Vancouver', 0);

INSERT OR IGNORE INTO menus
  (id, vendor_id, label, menu_date, deadline_at, status)
VALUES
  (1, 1, 'Friday Special', '2026-12-11', '2026-12-10T18:00:00-07:00', 'active');

INSERT OR IGNORE INTO dishes
  (id, menu_id, name, detail, category, is_halal, price_cents, sort_order)
VALUES
  (1, 1, 'Mutton Curry', 'Halal', 'curry', 1, NULL, 1),
  (2, 1, 'Kingfish Curry', 'Coconut milk & pepper', 'curry', 0, NULL, 2),
  (3, 1, 'Spicy Fried Potato & Dry Fish', '', 'curry', 0, NULL, 3),
  (4, 1, 'Creamy Cashew Curry', '', 'curry', 0, NULL, 4),
  (5, 1, 'Sweet Mango Curry', '', 'curry', 0, NULL, 5),
  (6, 1, 'Tempered Long Beans Curry', '', 'curry', 0, NULL, 6),
  (7, 1, 'Broccoli Mallum', '', 'curry', 0, NULL, 7),
  (8, 1, 'Chicken Fried Rice', 'Price on request', 'extra', 0, NULL, 8),
  (9, 1, 'Rice & Curry Packs', 'Price on request', 'extra', 0, NULL, 9);

INSERT OR IGNORE INTO packs
  (id, menu_id, name, dish_count, price_cents, freebies)
VALUES
  (1, 1, '5-Curries Pack', 5, 6500, 'Free Papadam & Moru Chilly'),
  (2, 1, 'All 7 Curries Pack', 7, 9000, 'Free 2-Egg Omelette, Papadam & Moru Chilly');
