-- migrate:up

ALTER TABLE receipt_sms
  MODIFY COLUMN archive_id INT NULL,
  ADD COLUMN settlement_id BIGINT UNSIGNED NULL AFTER archive_id,
  ADD UNIQUE KEY uq_receipt_sms_settlement_request (shop_id, settlement_id, request_id),
  ADD CONSTRAINT chk_receipt_sms_target CHECK ((archive_id IS NULL) <> (settlement_id IS NULL));

-- migrate:down

DELETE FROM receipt_sms WHERE settlement_id IS NOT NULL;

ALTER TABLE receipt_sms
  DROP CHECK chk_receipt_sms_target,
  DROP KEY uq_receipt_sms_settlement_request,
  DROP COLUMN settlement_id,
  MODIFY COLUMN archive_id INT NOT NULL;
