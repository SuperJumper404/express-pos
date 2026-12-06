-- migrate:up
CREATE TABLE loyalty_gift_requests (
  shopid int(11) NOT NULL,
  order_id int(11) NOT NULL,
  customer_id bigint unsigned NULL,
  reward_snapshot json NOT NULL,
  status varchar(12) NOT NULL DEFAULT 'requested',
  member_id char(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  accepted_by int(11) NULL,
  accepted_at datetime NULL,
  created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (shopid, order_id),
  CONSTRAINT fk_loyalty_gift_shop FOREIGN KEY (shopid) REFERENCES shop(id),
  CONSTRAINT chk_loyalty_gift_status CHECK (
    (status = 'requested' AND member_id IS NULL AND accepted_by IS NULL AND accepted_at IS NULL)
    OR (status = 'accepted' AND member_id IS NOT NULL AND accepted_by IS NOT NULL AND accepted_at IS NOT NULL)
  )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- migrate:down
DROP TABLE loyalty_gift_requests;
