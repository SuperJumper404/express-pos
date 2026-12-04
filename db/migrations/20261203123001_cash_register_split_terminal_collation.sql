-- migrate:up

ALTER TABLE cash_register_split_parts
  MODIFY terminal_key VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL;

-- migrate:down

ALTER TABLE cash_register_split_parts
  MODIFY terminal_key VARCHAR(191) NULL;
