-- migrate:up

ALTER TABLE receipt_sms
  ADD COLUMN terminal_payment_id INT NULL AFTER settlement_id,
  ADD UNIQUE KEY uq_receipt_sms_terminal_request (shop_id, terminal_payment_id, request_id),
  DROP CHECK chk_receipt_sms_target,
  ADD CONSTRAINT chk_receipt_sms_target CHECK (
    (archive_id IS NOT NULL) + (settlement_id IS NOT NULL) + (terminal_payment_id IS NOT NULL) = 1
  );

-- migrate:down

DELETE FROM receipt_sms WHERE terminal_payment_id IS NOT NULL;

ALTER TABLE receipt_sms
  DROP CHECK chk_receipt_sms_target,
  DROP KEY uq_receipt_sms_terminal_request,
  DROP COLUMN terminal_payment_id,
  ADD CONSTRAINT chk_receipt_sms_target CHECK ((archive_id IS NULL) <> (settlement_id IS NULL));
