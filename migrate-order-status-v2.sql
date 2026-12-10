-- Split order status into two independent tracks: payment_status and
-- fulfilment_status. Additive: keeps the old `status` column (kept in
-- sync by the app) so nothing breaks. Backfills from the old status.
ALTER TABLE orders ADD COLUMN payment_status TEXT NOT NULL DEFAULT 'awaiting_payment';
ALTER TABLE orders ADD COLUMN fulfilment_status TEXT NOT NULL DEFAULT 'received';
UPDATE orders SET payment_status = 'paid', fulfilment_status = 'received' WHERE status = 'confirmed';
UPDATE orders SET payment_status = 'paid', fulfilment_status = 'ready' WHERE status = 'ready';
UPDATE orders SET payment_status = 'paid', fulfilment_status = 'delivered' WHERE status = 'delivered';
UPDATE orders SET payment_status = 'paid', fulfilment_status = 'picked_up' WHERE status = 'picked_up';
UPDATE orders SET payment_status = 'cancelled', fulfilment_status = 'cancelled' WHERE status = 'cancelled';
-- awaiting_payment rows keep the defaults (payment awaiting_payment, fulfilment received).
