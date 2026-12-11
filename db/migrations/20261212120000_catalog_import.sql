-- migrate:up

ALTER TABLE category
  ADD COLUMN catalog_ref varchar(100) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
  ADD UNIQUE KEY uq_category_shop_catalog_ref (shopid, catalog_ref);

ALTER TABLE products
  ADD COLUMN catalog_ref varchar(100) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
  ADD UNIQUE KEY uq_product_shop_catalog_ref (shopid, catalog_ref);

CREATE TABLE catalog_import_steps (
  product_id int NOT NULL,
  step_id int NOT NULL,
  ref varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  PRIMARY KEY (product_id, step_id),
  UNIQUE KEY uq_catalog_import_step_ref (product_id, ref),
  CONSTRAINT fk_catalog_import_step_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE,
  CONSTRAINT fk_catalog_import_step_template FOREIGN KEY (step_id) REFERENCES customization_steps (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE catalog_import_choices (
  product_id int NOT NULL,
  step_id int NOT NULL,
  choice_id int NOT NULL,
  ref varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  image varchar(255) DEFAULT NULL,
  PRIMARY KEY (product_id, choice_id),
  UNIQUE KEY uq_catalog_import_choice_ref (product_id, step_id, ref),
  CONSTRAINT fk_catalog_import_choice_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE,
  CONSTRAINT fk_catalog_import_choice_step FOREIGN KEY (step_id) REFERENCES customization_steps (id) ON DELETE CASCADE,
  CONSTRAINT fk_catalog_import_choice_template FOREIGN KEY (choice_id) REFERENCES customization_step_choices (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- migrate:down

DROP TABLE catalog_import_choices;
DROP TABLE catalog_import_steps;
ALTER TABLE products DROP KEY uq_product_shop_catalog_ref, DROP COLUMN catalog_ref;
ALTER TABLE category DROP KEY uq_category_shop_catalog_ref, DROP COLUMN catalog_ref;
