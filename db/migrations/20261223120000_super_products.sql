-- migrate:up
ALTER TABLE products ADD COLUMN super_rules JSON NULL;

-- migrate:down
ALTER TABLE products DROP COLUMN super_rules;
