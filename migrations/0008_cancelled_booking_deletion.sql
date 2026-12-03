SET @booking_deletion_ddl = IF(
  EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = DATABASE()
      AND table_name = 'order_bookings'
      AND column_name = 'deleted_at'
  ),
  'SELECT 1',
  'ALTER TABLE order_bookings
     ADD COLUMN deleted_at DATETIME(3) NULL,
     ADD COLUMN deleted_by INT NULL,
     ADD CONSTRAINT fk_order_bookings_deleted_by
       FOREIGN KEY (deleted_by) REFERENCES users (id) ON DELETE SET NULL'
);

-- migrate:split

PREPARE booking_deletion_statement FROM @booking_deletion_ddl;

-- migrate:split

EXECUTE booking_deletion_statement;

-- migrate:split

DEALLOCATE PREPARE booking_deletion_statement;
