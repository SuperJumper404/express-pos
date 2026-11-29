-- migrate:up
ALTER TABLE shop ADD COLUMN qr_payment_provider VARCHAR(12) DEFAULT NULL;

-- migrate:down
ALTER TABLE shop DROP COLUMN qr_payment_provider;
