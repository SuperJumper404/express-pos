-- migrate:up
CREATE TABLE qr_checkout_attempts (
  shop_id INT NOT NULL,
  token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  service_point_id INT NOT NULL,
  order_id INT NOT NULL,
  order_number VARCHAR(255) NOT NULL,
  original_provider VARCHAR(32) NOT NULL,
  archive_id INT NULL,
  stripe_config JSON NULL,
  PRIMARY KEY (shop_id, token_hash),
  UNIQUE KEY uq_qr_checkout_order (shop_id, order_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO qr_checkout_attempts
  (shop_id, token_hash, service_point_id, order_id, order_number, original_provider)
SELECT o.shopid, SHA2(o.client_order_token, 256), o.service_point_id, o.id, o.ordernumber,
  CASE WHEN m.order_id IS NOT NULL THEN 'mollie' ELSE COALESCE(o.payment_provider, 'counter') END
FROM orders o
LEFT JOIN mollie_qr_attempts m ON m.order_id = o.id AND m.shop_id = o.shopid
WHERE o.order_source = 'table_qr' AND o.service_point_id IS NOT NULL AND o.client_order_token IS NOT NULL;

-- Mollie kept the original digest after cancellation and kept links for paid archives.
INSERT IGNORE INTO qr_checkout_attempts
  (shop_id, token_hash, service_point_id, order_id, order_number, original_provider, archive_id)
SELECT m.shop_id, m.token_hash, m.service_point_id, m.order_id, COALESCE(a.ordernumber, o.ordernumber),
  'mollie', m.archive_id
FROM mollie_qr_attempts m
LEFT JOIN orders o ON o.id = m.order_id AND o.shopid = m.shop_id
LEFT JOIN archives a ON a.id = m.archive_id AND a.shopid = m.shop_id
WHERE a.id IS NOT NULL OR o.id IS NOT NULL
ORDER BY m.order_id DESC;

-- migrate:down
DROP TABLE qr_checkout_attempts;
