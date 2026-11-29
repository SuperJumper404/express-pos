-- migrate:up
CREATE TABLE mollie_qr_attempts (
  order_id INT NOT NULL PRIMARY KEY,
  shop_id INT NOT NULL,
  service_point_id INT NOT NULL,
  token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  attempt_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  organization_id VARCHAR(128) NOT NULL,
  profile_id VARCHAR(128) NOT NULL,
  test_mode TINYINT(1) NOT NULL,
  amount_cents INT NOT NULL,
  session_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NULL,
  payment_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NULL,
  payment_status VARCHAR(32) NULL,
  recovery_cursor VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NULL,
  expiry_cursor VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NULL,
  state VARCHAR(32) NOT NULL DEFAULT 'creating',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  next_check_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_mollie_qr_attempt (attempt_key),
  UNIQUE KEY uq_mollie_qr_session (session_id),
  UNIQUE KEY uq_mollie_qr_payment (payment_id),
  KEY ix_mollie_qr_next (state, next_check_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
-- migrate:down
DROP TABLE mollie_qr_attempts;
