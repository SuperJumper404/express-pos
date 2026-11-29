-- migrate:up
ALTER TABLE mollie_qr_attempts ADD COLUMN archive_id INT DEFAULT NULL,
  ADD UNIQUE KEY uq_mollie_qr_archive (archive_id);

CREATE TABLE mollie_qr_refunds (
  order_id INT NOT NULL PRIMARY KEY,
  shop_id INT NOT NULL,
  request_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
  refund_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
  requested_cents INT NOT NULL DEFAULT 0,
  submitted_at DATETIME NULL,
  submitted_credential CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  last_post_at DATETIME NULL,
  refunded_cents INT NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'idle',
  next_check_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_mollie_qr_refund_check (status, next_check_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- migrate:down
DROP TABLE mollie_qr_refunds;
ALTER TABLE mollie_qr_attempts DROP COLUMN archive_id;
