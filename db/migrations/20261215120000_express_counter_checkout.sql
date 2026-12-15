-- migrate:up

ALTER TABLE orders
  ADD COLUMN counter_checkout_hold VARCHAR(16) NULL,
  ADD COLUMN payment_parts JSON NULL;

ALTER TABLE archives
  ADD COLUMN payment_parts JSON NULL,
  ADD COLUMN counter_split_order_id INT NULL,
  ADD COLUMN counter_checkout_token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD COLUMN counter_checkout_payload_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD UNIQUE KEY uq_archives_shop_counter_split_order (shopid, counter_split_order_id),
  ADD UNIQUE KEY uq_archives_shop_counter_checkout_token (shopid, counter_checkout_token_hash);

-- migrate:down

ALTER TABLE archives
  DROP KEY uq_archives_shop_counter_checkout_token,
  DROP KEY uq_archives_shop_counter_split_order,
  DROP COLUMN counter_checkout_payload_hash,
  DROP COLUMN counter_checkout_token_hash,
  DROP COLUMN counter_split_order_id,
  DROP COLUMN payment_parts;

ALTER TABLE orders
  DROP COLUMN payment_parts,
  DROP COLUMN counter_checkout_hold;
