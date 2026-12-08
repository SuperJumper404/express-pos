-- migrate:up

ALTER TABLE customization_steps
  ADD COLUMN default_position INT NULL DEFAULT NULL;

ALTER TABLE products
  ADD COLUMN customization_order_mode ENUM('default', 'custom') NOT NULL DEFAULT 'custom';

-- migrate:down

ALTER TABLE products
  DROP COLUMN customization_order_mode;

ALTER TABLE customization_steps
  DROP COLUMN default_position;
