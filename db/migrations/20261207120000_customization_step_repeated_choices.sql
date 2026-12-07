-- migrate:up
ALTER TABLE customization_steps
  ADD COLUMN allow_repeated_choices BOOLEAN NOT NULL DEFAULT FALSE;

-- migrate:down
ALTER TABLE customization_steps
  DROP COLUMN allow_repeated_choices;
