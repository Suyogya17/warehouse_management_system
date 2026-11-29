-- Apply after the legacy import tracking tables have been installed.
SET @packing_weight_columns = CONCAT_WS(', ',
  IF(EXISTS(
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'import_order_items'
      AND column_name = 'weight_per_carton_kg'
  ), NULL, 'ADD COLUMN weight_per_carton_kg DECIMAL(12,3) NULL'),
  IF(EXISTS(
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'import_order_items'
      AND column_name = 'total_weight_kg'
  ), NULL, 'ADD COLUMN total_weight_kg DECIMAL(12,3) NULL')
);
-- migrate:split
SET @packing_weight_sql = IF(@packing_weight_columns = '', 'SELECT 1',
  CONCAT('ALTER TABLE import_order_items ', @packing_weight_columns)
);
-- migrate:split
PREPARE packing_weight_statement FROM @packing_weight_sql;
-- migrate:split
EXECUTE packing_weight_statement;
-- migrate:split
DEALLOCATE PREPARE packing_weight_statement;
