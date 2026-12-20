// SQLite access layer. Every multi-row state change runs inside BEGIN IMMEDIATE.
import { DatabaseSync } from "node:sqlite";
import { SCHEMA_SQL, SCHEMA_VERSION } from "./schema.js";
import { ZecError } from "../errors/zecError.js";
import { migrateToV2 } from "./migrate.js";

export function openDb(path) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA_SQL);
  db.prepare("INSERT OR IGNORE INTO schema_meta(key, value) VALUES('schema_version', ?)").run(String(1));
  migrateToV2(db);
  db.prepare("UPDATE schema_meta SET value=? WHERE key='schema_version'").run(String(SCHEMA_VERSION));
  return db;
}

/** Run fn inside BEGIN IMMEDIATE; roll back on any throw. */
export function tx(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function getRow(db, sql, ...params) {
  return db.prepare(sql).get(...params) ?? null;
}

export function allRows(db, sql, ...params) {
  return db.prepare(sql).all(...params);
}

export function changes(result) {
  return Number(result.changes);
}

export function assertOne(result, code, message) {
  if (changes(result) !== 1) throw new ZecError(code, message);
}
