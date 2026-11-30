-- migrate:up
ALTER TABLE customer_addresses
  ADD COLUMN last_used_at DATETIME(6) NULL,
  ADD COLUMN last_delivery_id BIGINT UNSIGNED NULL,
  ADD COLUMN postal_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD COLUMN staff_only TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE customers ADD COLUMN delivery_addresses_imported TINYINT(1) NOT NULL DEFAULT 0;

-- migrate:down
ALTER TABLE customers DROP COLUMN delivery_addresses_imported;
ALTER TABLE customer_addresses DROP COLUMN staff_only, DROP COLUMN postal_key, DROP COLUMN last_delivery_id, DROP COLUMN last_used_at;
