ALTER TABLE price_update_items ADD COLUMN result TEXT CHECK (result IN ('valid', 'corrected', 'error'));
ALTER TABLE price_update_items ADD COLUMN catalog_price REAL;
ALTER TABLE price_update_items ADD COLUMN catalog_price_max REAL;
ALTER TABLE price_update_items ADD COLUMN api_price REAL;
ALTER TABLE price_update_items ADD COLUMN api_price_max REAL;
ALTER TABLE price_update_items ADD COLUMN price_applied INTEGER CHECK (price_applied IN (0, 1));
ALTER TABLE price_update_items ADD COLUMN checked_at TEXT;
