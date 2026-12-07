-- migrate:up

ALTER TABLE orderdetail_customization_snapshots
  ADD COLUMN selection_path JSON NULL;

ALTER TABLE archivesdetail_customization_snapshots
  ADD COLUMN selection_path JSON NULL;

-- migrate:down

ALTER TABLE archivesdetail_customization_snapshots DROP COLUMN selection_path;

ALTER TABLE orderdetail_customization_snapshots DROP COLUMN selection_path;
