CREATE TABLE IF NOT EXISTS order_bookings (
  id INT NOT NULL AUTO_INCREMENT,
  user_id INT NOT NULL,
  status ENUM('ACTIVE', 'CANCELLED', 'CONVERTED') NOT NULL DEFAULT 'ACTIVE',
  created_at DATETIME(3) NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  version INT UNSIGNED NOT NULL DEFAULT 1,
  extension_status ENUM('NONE', 'REQUESTED', 'APPROVED', 'DECLINED') NOT NULL DEFAULT 'NONE',
  extension_reason VARCHAR(500) NULL,
  extension_requested_at DATETIME(3) NULL,
  extension_decided_at DATETIME(3) NULL,
  extension_decided_by INT NULL,
  converted_order_id INT NULL,
  PRIMARY KEY (id),
  KEY idx_order_bookings_user_status (user_id, status, expires_at),
  KEY idx_order_bookings_extension (extension_status, status, expires_at),
  UNIQUE KEY uq_order_bookings_converted_order (converted_order_id),
  CONSTRAINT fk_order_bookings_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_order_bookings_decider FOREIGN KEY (extension_decided_by) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT fk_order_bookings_order FOREIGN KEY (converted_order_id) REFERENCES orders (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- migrate:split

CREATE TABLE IF NOT EXISTS order_booking_items (
  booking_id INT NOT NULL,
  finished_good_id INT NOT NULL,
  qty_pairs INT UNSIGNED NOT NULL,
  PRIMARY KEY (booking_id, finished_good_id),
  KEY idx_booking_items_product (finished_good_id, booking_id),
  CONSTRAINT fk_booking_items_booking FOREIGN KEY (booking_id) REFERENCES order_bookings (id) ON DELETE CASCADE,
  CONSTRAINT fk_booking_items_product FOREIGN KEY (finished_good_id) REFERENCES finished_goods (id)
) ENGINE=InnoDB;
