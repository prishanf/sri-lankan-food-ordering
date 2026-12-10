-- Vendor v2 — migration for the live D1 database.
-- Run once with: python3 d1-apply.py <db-id> migrate-vendor-v2.sql
-- (schema.sql already includes these columns for fresh deploys.)
-- menus.image_b64: the week's flyer photo, uploaded by the vendor when
-- publishing (downscaled client-side to ~800px JPEG, stored as a
-- data:image/jpeg;base64,... URL). The customer page shows it as the hero.
-- orders.is_example: 1 for the seeded example order (AMB-EX-1000) so the
-- vendor can see what an order looks like; test/verify scripts must ignore
-- is_example orders when checking that live data is clean.
-- orders.fulfilment: 'delivery' | 'pickup' (pickup = customer collects
-- from the vendor, no delivery address).
-- orders.payment_method: 'etransfer' | 'cash' (cash = pay on delivery/pickup).

ALTER TABLE menus ADD COLUMN image_b64 TEXT;
ALTER TABLE orders ADD COLUMN is_example INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN fulfilment TEXT NOT NULL DEFAULT 'delivery';
ALTER TABLE orders ADD COLUMN payment_method TEXT NOT NULL DEFAULT 'etransfer';
