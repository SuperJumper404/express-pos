-- migrate:up
CREATE TABLE shop_customization_formulas (
  shop_id INT NOT NULL PRIMARY KEY,
  rules JSON NOT NULL,
  CONSTRAINT fk_customization_formulas_shop FOREIGN KEY (shop_id) REFERENCES shop(id) ON DELETE CASCADE
) ENGINE=InnoDB;

-- migrate:down
DROP TABLE shop_customization_formulas;
