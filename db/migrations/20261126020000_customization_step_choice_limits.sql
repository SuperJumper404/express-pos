-- migrate:up
ALTER TABLE customization_steps
  ADD COLUMN default_minimum_choices INT DEFAULT NULL,
  ADD COLUMN default_maximum_choices INT DEFAULT NULL;

-- migrate:down
ALTER TABLE customization_steps
  DROP COLUMN default_minimum_choices,
  DROP COLUMN default_maximum_choices;
