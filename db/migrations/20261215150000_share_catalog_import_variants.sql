-- migrate:up

ALTER TABLE customization_steps
  ADD COLUMN catalog_import_shared_variants tinyint DEFAULT NULL,
  ADD COLUMN catalog_import_replaced_by int DEFAULT NULL,
  ADD UNIQUE KEY uq_catalog_import_shared_variants (shop_id, catalog_import_shared_variants);

-- migrate:down

ALTER TABLE customization_steps
  DROP KEY uq_catalog_import_shared_variants,
  DROP COLUMN catalog_import_shared_variants,
  DROP COLUMN catalog_import_replaced_by;
