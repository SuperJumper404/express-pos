-- migrate:up
ALTER TABLE cash_register_split_parts ADD COLUMN item_selection JSON NULL;

-- migrate:down
ALTER TABLE cash_register_split_parts DROP COLUMN item_selection;
