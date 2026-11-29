-- Packing lists can contain bilingual descriptions and notes.
-- Convert those fields while retaining their existing types and nullability.
ALTER TABLE import_orders
  MODIFY COLUMN notes TEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL;

-- migrate:split

ALTER TABLE import_order_items
  MODIFY COLUMN material_name VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  MODIFY COLUMN notes TEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL;
