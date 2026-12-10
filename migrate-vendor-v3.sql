-- Vendor logo (data:image/... URL, set by the vendor from their Profile
-- section or by the admin). Shown on the vendor ordering page and in the
-- vendors directory.
ALTER TABLE vendors ADD COLUMN logo_b64 TEXT;
