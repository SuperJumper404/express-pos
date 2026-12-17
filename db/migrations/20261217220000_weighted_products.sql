-- migrate:up

ALTER TABLE products
  ADD COLUMN sale_unit ENUM('unit', 'kg') NOT NULL DEFAULT 'unit';

ALTER TABLE orderdetail
  ADD COLUMN weight_grams SMALLINT UNSIGNED NULL,
  ADD COLUMN price_per_kg DECIMAL(10,2) NULL;

ALTER TABLE archivesdetail
  ADD COLUMN weight_grams SMALLINT UNSIGNED NULL,
  ADD COLUMN price_per_kg DECIMAL(10,2) NULL;

-- migrate:down

ALTER TABLE archivesdetail DROP COLUMN weight_grams, DROP COLUMN price_per_kg;
ALTER TABLE orderdetail DROP COLUMN weight_grams, DROP COLUMN price_per_kg;
ALTER TABLE products DROP COLUMN sale_unit;
