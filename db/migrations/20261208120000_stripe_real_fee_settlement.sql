-- migrate:up
ALTER TABLE stripe_terminal_payments ADD COLUMN stripe_margin_bps SMALLINT UNSIGNED NULL;
ALTER TABLE delivery_checkout_sessions ADD COLUMN stripe_margin_bps SMALLINT UNSIGNED NULL;

CREATE TABLE stripe_settlement_accounts (
  shop_id INT NOT NULL,
  stripe_account_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  debt_cents BIGINT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (shop_id, stripe_account_id)
) ENGINE=InnoDB;

CREATE TABLE stripe_settlements (
  payment_intent_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  shop_id INT NOT NULL,
  stripe_account_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  margin_bps SMALLINT UNSIGNED NOT NULL,
  charge_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL,
  gross_cents INT UNSIGNED NULL,
  processing_fee_cents INT UNSIGNED NULL,
  refunded_cents INT UNSIGNED NULL,
  refund_fee_cents INT NULL,
  margin_cents INT UNSIGNED NULL,
  merchant_target_cents BIGINT NOT NULL DEFAULT 0,
  revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
  due_at DATETIME(6) NULL,
  PRIMARY KEY (payment_intent_id),
  KEY stripe_settlement_due (due_at, payment_intent_id),
  KEY stripe_settlement_merchant (shop_id, stripe_account_id)
) ENGINE=InnoDB;

CREATE TABLE stripe_settlement_movements (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  payment_intent_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  shop_id INT NOT NULL,
  stripe_account_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  amount_cents INT UNSIGNED NOT NULL,
  kind ENUM('transfer','reversal') NOT NULL,
  status ENUM('pending','succeeded','insufficient_balance') NOT NULL DEFAULT 'pending',
  stripe_movement_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL,
  reversed_transfer_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  submitted_at DATETIME(6) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY stripe_unique_settlement_movement (stripe_movement_id),
  KEY stripe_pending_settlement_movement (shop_id, stripe_account_id, status),
  KEY stripe_settlement_movement_payment (payment_intent_id, kind, status)
) ENGINE=InnoDB;

-- migrate:down
DROP TABLE stripe_settlement_movements;
DROP TABLE stripe_settlements;
DROP TABLE stripe_settlement_accounts;
ALTER TABLE delivery_checkout_sessions DROP COLUMN stripe_margin_bps;
ALTER TABLE stripe_terminal_payments DROP COLUMN stripe_margin_bps;
