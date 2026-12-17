-- migrate:up

ALTER TABLE orders ADD COLUMN requested_ready_time TIME NULL;
ALTER TABLE archives ADD COLUMN requested_ready_time TIME NULL;

-- migrate:down

ALTER TABLE archives DROP COLUMN requested_ready_time;
ALTER TABLE orders DROP COLUMN requested_ready_time;
