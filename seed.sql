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

-- Example order (is_example = 1): one realistic 5-Curries Pack order in
-- awaiting_payment, so the vendor can see what an order looks like and try
-- the status buttons. Idempotent: the fixed order_number makes the
-- INSERT OR IGNORE a no-op on re-runs, and the order_dishes insert is
-- guarded by NOT EXISTS. The vendor can delete it from the Vendor tab.
-- It is a delivery order (it has an address). Test/verify scripts must
-- ignore is_example orders when checking that live data is clean.
INSERT OR IGNORE INTO orders
  (order_number, vendor_id, menu_id, pack_id, customer_name, customer_phone,
   address, postal_code, notes, delivery_in_zone, total_cents, status,
   payment_status, fulfilment_status,
   is_example, fulfilment, payment_method, whatsapp_status)
VALUES
  ('AMB-EX-1000', 1, 1, 1, 'Example Customer', '604-555-0100',
   '1 Sample Street, Vancouver', 'V6B 1A1',
   'Example order — shows how a real order looks. Delete it from the Vendor tab when you no longer need it.',
   1, 6500, 'awaiting_payment', 'awaiting_payment', 'received',
   1, 'delivery', 'etransfer', 'not_configured');

INSERT INTO order_dishes (order_id, dish_id, dish_name, category)
SELECT o.id, d.id, d.name, 'curry'
FROM orders o JOIN dishes d ON d.menu_id = 1 AND d.category = 'curry' AND d.sort_order <= 5
WHERE o.order_number = 'AMB-EX-1000'
AND NOT EXISTS (SELECT 1 FROM order_dishes od WHERE od.order_id = o.id);
