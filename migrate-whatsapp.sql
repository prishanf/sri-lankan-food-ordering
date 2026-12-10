-- WhatsApp order notifications — migration for the live D1 database.
-- Run once with: python3 d1-apply.py <db-id> migrate-whatsapp.sql
-- (schema.sql already includes these columns for fresh deploys.)
-- Adds whatsapp_status ('not_configured' | 'sent' | 'failed') and the
-- WhatsApp message id to each order. The send never fails the order:
-- missing secrets -> 'not_configured', API error -> 'failed'.

ALTER TABLE orders ADD COLUMN whatsapp_status TEXT NOT NULL DEFAULT 'not_configured';
ALTER TABLE orders ADD COLUMN whatsapp_message_id TEXT;
