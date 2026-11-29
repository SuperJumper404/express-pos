-- migrate:up
ALTER TABLE mollie_oauth_attempts
  ADD COLUMN client_link_id varchar(64) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
  ADD COLUMN client_link_expires_at datetime DEFAULT NULL;

-- migrate:down
ALTER TABLE mollie_oauth_attempts
  DROP COLUMN client_link_id,
  DROP COLUMN client_link_expires_at;
