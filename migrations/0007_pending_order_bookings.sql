SET @booking_source_ddl = IF(
  EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = DATABASE()
      AND table_name = 'order_bookings'
      AND column_name = 'source_order_id'
  ),
  'SELECT 1',
  'ALTER TABLE order_bookings
     ADD COLUMN source_order_id INT NULL,
     ADD UNIQUE KEY uq_order_bookings_source_order (source_order_id),
     ADD CONSTRAINT fk_order_bookings_source_order
       FOREIGN KEY (source_order_id) REFERENCES orders (id) ON DELETE SET NULL'
);

-- migrate:split

PREPARE booking_source_statement FROM @booking_source_ddl;

-- migrate:split

EXECUTE booking_source_statement;

-- migrate:split

DEALLOCATE PREPARE booking_source_statement;
