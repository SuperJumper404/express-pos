-- migrate:up
ALTER TABLE loyalty_members
  ADD COLUMN card_state ENUM('legacy','pending','verified') NOT NULL DEFAULT 'legacy';

-- migrate:down
ALTER TABLE loyalty_members DROP COLUMN card_state;
