-- migrate:up
ALTER TABLE mollie_qr_attempts ADD COLUMN bank_method VARCHAR(16) DEFAULT NULL;

-- migrate:down
ALTER TABLE mollie_qr_attempts DROP COLUMN bank_method;
