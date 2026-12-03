-- migrate:up

CREATE TABLE receipt_sms (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  shop_id INT NOT NULL,
  archive_id INT NOT NULL,
  request_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  destination VARCHAR(16) NOT NULL,
  provider ENUM('textbee','twilio') NOT NULL DEFAULT 'textbee',
  state ENUM('queued','sending','pending','sent','delivered','failed','uncertain') NOT NULL DEFAULT 'queued',
  textbee_batch_id VARCHAR(24) NULL,
  textbee_device_id VARCHAR(24) NULL,
  twilio_message_id VARCHAR(34) NULL,
  next_check_at DATETIME NOT NULL,
  created_at DATETIME NOT NULL,
  expires_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_receipt_sms_request (shop_id, archive_id, request_id),
  KEY idx_receipt_sms_work (state, next_check_at),
  KEY idx_receipt_sms_expiration (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- migrate:down

DROP TABLE receipt_sms;
