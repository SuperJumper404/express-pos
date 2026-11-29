-- migrate:up
ALTER TABLE stripe_terminal_readers
  ADD COLUMN provider ENUM('stripe','mollie') NOT NULL DEFAULT 'stripe',
  ADD COLUMN mollie_terminal_id VARCHAR(191) NULL,
  ADD COLUMN mollie_profile_id VARCHAR(191) NULL,
  ADD COLUMN mollie_test_mode TINYINT(1) NULL,
  MODIFY stripe_reader_id VARCHAR(191) NULL,
  MODIFY terminal_location_id INT NULL,
  DROP INDEX uq_terminal_reader_active_user,
  DROP INDEX uq_terminal_reader_active_service_point,
  ADD UNIQUE KEY uq_terminal_reader_active_user (provider,active_assigned_user_id),
  ADD UNIQUE KEY uq_terminal_reader_active_service_point (provider,active_assigned_service_point_id),
  ADD UNIQUE KEY uq_terminal_reader_mollie (shopid,mollie_terminal_id,mollie_test_mode);

ALTER TABLE stripe_terminal_payments
  ADD COLUMN provider ENUM('stripe','mollie') NOT NULL DEFAULT 'stripe',
  ADD COLUMN mollie_payment_id VARCHAR(191) NULL,
  ADD COLUMN mollie_terminal_id VARCHAR(191) NULL,
  ADD COLUMN mollie_profile_id VARCHAR(191) NULL,
  ADD COLUMN mollie_organization_id VARCHAR(191) NULL,
  ADD COLUMN mollie_test_mode TINYINT(1) NULL,
  ADD COLUMN mollie_request_hash CHAR(64) NULL,
  ADD COLUMN mollie_service_point_id INT NULL,
  ADD COLUMN mollie_create_submitted_at DATETIME NULL,
  ADD COLUMN mollie_create_credential CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD COLUMN mollie_create_last_post_at DATETIME NULL,
  ADD COLUMN mollie_last_checked_at DATETIME NULL,
  ADD COLUMN mollie_tip_cents INT UNSIGNED NOT NULL DEFAULT 0,
  ADD COLUMN mollie_cancel_requested TINYINT(1) NOT NULL DEFAULT 0,
  MODIFY stripe_connected_account_id VARCHAR(191) NULL,
  ADD UNIQUE KEY uq_terminal_payment_mollie (mollie_payment_id);

ALTER TABLE stripe_terminal_payment_orders
  ADD COLUMN mollie_archive_id INT NULL,
  ADD UNIQUE KEY uq_terminal_mollie_archive (shopid,mollie_archive_id),
  ADD COLUMN mollie_refund_id VARCHAR(191) NULL,
  ADD COLUMN mollie_refund_submitted_at DATETIME NULL,
  ADD COLUMN mollie_refund_credential CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD COLUMN mollie_refund_last_post_at DATETIME NULL,
  ADD UNIQUE KEY uq_terminal_order_mollie_refund (mollie_refund_id);

-- migrate:down
-- Established Mollie transactions require their provider references for reconciliation.
-- Refuse downgrade once any Mollie readers or payment sessions exist.
CREATE TEMPORARY TABLE mollie_terminal_downgrade_check (has_mollie_data INT NOT NULL CHECK (has_mollie_data=0));
INSERT INTO mollie_terminal_downgrade_check SELECT
  EXISTS (SELECT 1 FROM stripe_terminal_payments WHERE provider='mollie')
  OR EXISTS (SELECT 1 FROM stripe_terminal_readers WHERE provider='mollie');
DROP TEMPORARY TABLE mollie_terminal_downgrade_check;
ALTER TABLE stripe_terminal_payment_orders DROP INDEX uq_terminal_order_mollie_refund,
  DROP INDEX uq_terminal_mollie_archive, DROP COLUMN mollie_archive_id, DROP COLUMN mollie_refund_submitted_at,
  DROP COLUMN mollie_refund_credential, DROP COLUMN mollie_refund_last_post_at, DROP COLUMN mollie_refund_id;
ALTER TABLE stripe_terminal_payments DROP INDEX uq_terminal_payment_mollie, MODIFY stripe_connected_account_id VARCHAR(191) NOT NULL,
  DROP COLUMN mollie_tip_cents, DROP COLUMN mollie_last_checked_at, DROP COLUMN mollie_cancel_requested, DROP COLUMN mollie_create_submitted_at,
  DROP COLUMN mollie_create_credential, DROP COLUMN mollie_create_last_post_at, DROP COLUMN mollie_service_point_id, DROP COLUMN mollie_request_hash,
  DROP COLUMN mollie_organization_id, DROP COLUMN mollie_test_mode, DROP COLUMN mollie_profile_id,
  DROP COLUMN mollie_terminal_id, DROP COLUMN mollie_payment_id, DROP COLUMN provider;
ALTER TABLE stripe_terminal_readers DROP INDEX uq_terminal_reader_mollie,
  DROP INDEX uq_terminal_reader_active_user, DROP INDEX uq_terminal_reader_active_service_point,
  ADD UNIQUE KEY uq_terminal_reader_active_user (active_assigned_user_id),
  ADD UNIQUE KEY uq_terminal_reader_active_service_point (active_assigned_service_point_id),
  MODIFY stripe_reader_id VARCHAR(191) NOT NULL, MODIFY terminal_location_id INT NOT NULL,
  DROP COLUMN mollie_test_mode, DROP COLUMN mollie_profile_id, DROP COLUMN mollie_terminal_id, DROP COLUMN provider;
