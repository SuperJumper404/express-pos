-- migrate:up
ALTER TABLE customization_steps
  ADD COLUMN included_choices INT UNSIGNED NOT NULL DEFAULT 0;

-- migrate:down
ALTER TABLE customization_steps DROP COLUMN included_choices;
