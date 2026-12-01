-- migrate:up
ALTER TABLE customers ADD COLUMN phone_edited_by_staff TINYINT(1) NOT NULL DEFAULT 0;

-- migrate:down
ALTER TABLE customers DROP COLUMN phone_edited_by_staff;
