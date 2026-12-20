// In-place migration from schema version 1 to 2 (ZCASH-010-R1). Table rebuild per SQLite's documented
// procedure: foreign keys off, new table, copy every row, drop, rename, foreign_key_check, commit.
// Nothing is deleted: every pre-existing review, evidence row, decision and pack keeps its id and content.
import { ZecError } from "../errors/zecError.js";

const REVIEWS_V2 = `CREATE TABLE reviews_v2 (
  id TEXT PRIMARY KEY,
  repo_owner TEXT NOT NULL,
  repo_name TEXT NOT NULL,
  commit_sha TEXT NOT NULL CHECK (length(commit_sha) = 40 AND commit_sha NOT GLOB '*[^0-9a-f]*'),
  criteria_version TEXT NOT NULL,
  criteria_json TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('live','fixture')),
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  base_review_id TEXT REFERENCES reviews(id),
  revision_no INTEGER NOT NULL DEFAULT 1 CHECK (revision_no >= 1),
  UNIQUE (repo_owner, repo_name, commit_sha, criteria_version, revision_no)
)`;

export function needsReviewsMigration(db) {
  return !db.prepare("PRAGMA table_info(reviews)").all().some((c) => c.name === "base_review_id");
}

export function migrateToV2(db) {
  if (!needsReviewsMigration(db)) return false;
  const before = db.prepare("SELECT COUNT(*) AS n FROM reviews").get().n;
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(REVIEWS_V2);
      db.exec(`INSERT INTO reviews_v2 (id, repo_owner, repo_name, commit_sha, criteria_version, criteria_json, mode, status, created_at, base_review_id, revision_no)
        SELECT id, repo_owner, repo_name, commit_sha, criteria_version, criteria_json, mode, status, created_at, NULL, 1 FROM reviews`);
      const copied = db.prepare("SELECT COUNT(*) AS n FROM reviews_v2").get().n;
      if (copied !== before) throw new ZecError("migration_row_mismatch", `copied ${copied} of ${before} reviews`);
      db.exec("DROP TABLE reviews");
      db.exec("ALTER TABLE reviews_v2 RENAME TO reviews");
      const bad = db.prepare("PRAGMA foreign_key_check").all();
      if (bad.length) throw new ZecError("migration_fk_violation", `${bad.length} foreign key violation(s) after migration`);
      db.exec("UPDATE schema_meta SET value='2' WHERE key='schema_version'");
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
  return true;
}
