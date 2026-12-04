-- migrate:up
ALTER TABLE shop ADD COLUMN active_payment_provider varchar(12) NOT NULL DEFAULT 'stripe';
ALTER TABLE mollie_connections ADD COLUMN profile_id varchar(64) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL;

-- migrate:down
ALTER TABLE mollie_connections DROP COLUMN profile_id;
ALTER TABLE shop DROP COLUMN active_payment_provider;
