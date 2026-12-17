-- migrate:up

ALTER TABLE orders ADD COLUMN content_modified_at DATETIME NULL;

-- migrate:down

ALTER TABLE orders DROP COLUMN content_modified_at;
