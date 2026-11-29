-- migrate:up

ALTER TABLE `shop`
  ADD COLUMN `kitchen_printer_mode` varchar(16) NOT NULL DEFAULT 'default',
  ADD COLUMN `kitchen_printer_ip` varchar(15) NULL;

-- migrate:down

ALTER TABLE `shop`
  DROP COLUMN `kitchen_printer_mode`,
  DROP COLUMN `kitchen_printer_ip`;
