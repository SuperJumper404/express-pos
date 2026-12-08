-- migrate:up

ALTER TABLE shop
  ADD COLUMN cash_printer_destinations JSON NULL,
  ADD COLUMN kitchen_printer_destinations JSON NULL;

-- migrate:down

ALTER TABLE shop
  DROP COLUMN cash_printer_destinations,
  DROP COLUMN kitchen_printer_destinations;
