-- migrate:up

ALTER TABLE cash_register_settlements ADD COLUMN payment_parts JSON NULL;

CREATE TABLE cash_register_split_parts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  shopid INT NOT NULL,
  order_id INT NOT NULL,
  cashier_id INT NOT NULL,
  request_id CHAR(36) NOT NULL,
  amount_cents INT UNSIGNED NOT NULL,
  payment_method VARCHAR(64) NOT NULL,
  terminal_key VARCHAR(191) NULL,
  failed_without_payment TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (id),
  UNIQUE KEY uq_cash_split_request (shopid, order_id, request_id),
  UNIQUE KEY uq_cash_split_terminal (shopid, terminal_key),
  KEY idx_cash_split_order (shopid, order_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- migrate:down

DROP TABLE cash_register_split_parts;
ALTER TABLE cash_register_settlements DROP COLUMN payment_parts;
