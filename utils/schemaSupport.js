const { query } = require("../config/db");

const cache = new Map();

const checkSchema = (key, sql, params, execute) => {
  const cached = cache.get(key);
  if (typeof cached === "boolean" || (cached && execute === query)) return cached;

  // A transaction must be able to inspect its schema even when the main pool is full.
  const pendingCheck = execute(sql, params)
    .then((result) => {
      const exists = result.length > 0;
      cache.set(key, exists);
      return exists;
    })
    .catch((error) => {
      if (cache.get(key) === pendingCheck) cache.delete(key);
      throw error;
    });

  if (execute === query) cache.set(key, pendingCheck);
  return pendingCheck;
};

const hasColumn = async (tableName, columnName, execute = query) =>
  checkSchema(
    `${tableName}.${columnName}`,
    `SELECT 1
     FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?
     LIMIT 1`,
    [tableName, columnName],
    execute
  );

const hasTable = async (tableName, execute = query) =>
  checkSchema(
    `table.${tableName}`,
    `SELECT 1
     FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = ?
     LIMIT 1`,
    [tableName],
    execute
  );

module.exports = {
  hasColumn,
  hasTable,
};
