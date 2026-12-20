// SQLite schema, version 2 (DATA_MODEL.md). Money is INTEGER zatoshi.
// 2 (ZCASH-010-R1): review revisions (base_review_id, revision_no), collection_runs, finding_revalidations.
// Version 1 databases are migrated in place by src/store/db.js (table rebuild; no data is dropped).
export const SCHEMA_VERSION = 2;

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS reviews (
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
);

CREATE TABLE IF NOT EXISTS evidence_items (
  id TEXT PRIMARY KEY,
  review_id TEXT NOT NULL REFERENCES reviews(id),
  kind TEXT NOT NULL CHECK (kind IN ('file','commit_meta','check_status','missing')),
  path TEXT,
  blob_sha TEXT,
  content_sha256 TEXT,
  line_start INTEGER,
  line_end INTEGER,
  excerpt TEXT,
  truncated INTEGER NOT NULL DEFAULT 0 CHECK (truncated IN (0,1)),
  source_url TEXT,
  observed_at TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('live','fixture'))
);
CREATE INDEX IF NOT EXISTS ix_evidence_review ON evidence_items(review_id, kind);

CREATE TABLE IF NOT EXISTS check_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  review_id TEXT NOT NULL REFERENCES reviews(id),
  criterion_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('PASS','FAIL','UNKNOWN')),
  evidence_ids TEXT NOT NULL,
  reason TEXT NOT NULL,
  engine_version TEXT NOT NULL,
  UNIQUE (review_id, criterion_id, engine_version)
);

CREATE TABLE IF NOT EXISTS inference_calls (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  review_id TEXT NOT NULL REFERENCES reviews(id),
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('in_flight','succeeded','failed_retryable','failed_final','unknown_outcome')),
  provider_ref TEXT,
  attempt INTEGER NOT NULL DEFAULT 1,
  max_authorization_cents INTEGER NOT NULL,
  cost_cents_observed REAL,
  error_code TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('live','fixture'))
);

CREATE TABLE IF NOT EXISTS findings (
  id TEXT PRIMARY KEY,
  review_id TEXT NOT NULL REFERENCES reviews(id),
  inference_call_id TEXT NOT NULL REFERENCES inference_calls(id),
  severity TEXT NOT NULL CHECK (severity IN ('info','minor','major','blocker')),
  claim TEXT NOT NULL,
  evidence_ids TEXT NOT NULL,
  limitation TEXT NOT NULL,
  remediation TEXT
);

CREATE TABLE IF NOT EXISTS invoices (
  id TEXT PRIMARY KEY,
  review_id TEXT NOT NULL REFERENCES reviews(id),
  address TEXT NOT NULL UNIQUE,
  expected_zat INTEGER NOT NULL CHECK (expected_zat > 0),
  pool TEXT NOT NULL CHECK (pool = 'ironwood'),
  state TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  paid_txid TEXT UNIQUE,
  paid_at TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('live','fixture')),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS observations (
  txid TEXT NOT NULL,
  invoice_id TEXT NOT NULL REFERENCES invoices(id),
  height INTEGER NOT NULL,
  zat INTEGER NOT NULL,
  pool TEXT NOT NULL,
  to_address TEXT NOT NULL,
  confirmations INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('seen_mined','confirmed','orphaned')),
  verdict TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_tip INTEGER NOT NULL,
  PRIMARY KEY (txid, invoice_id)
);

CREATE TABLE IF NOT EXISTS sync_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chain_tip INTEGER,
  mode TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  outcome TEXT
);

CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  review_id TEXT NOT NULL REFERENCES reviews(id),
  reviewer TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('accepted','rejected','needs_work')),
  is_override INTEGER NOT NULL CHECK (is_override IN (0,1)),
  justification TEXT,
  engine_outcome_summary TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK (is_override = 0 OR length(justification) >= 20)
);

CREATE TABLE IF NOT EXISTS evidence_packs (
  id TEXT PRIMARY KEY,
  review_id TEXT NOT NULL REFERENCES reviews(id),
  body_sha256 TEXT NOT NULL,
  signature_ed25519 TEXT NOT NULL,
  signing_key_id TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- FIXTURE chain used only in fixture mode (never mixed with LIVE watch-only data).
CREATE TABLE IF NOT EXISTS fixture_chain (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  tip INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS fixture_outputs (
  txid TEXT NOT NULL,
  to_address TEXT NOT NULL,
  height INTEGER NOT NULL,
  zat INTEGER NOT NULL CHECK (zat > 0),
  pool TEXT NOT NULL,
  PRIMARY KEY (txid, to_address)
);
-- Public invoice addresses imported from a file. An address is allocated to at most one invoice, forever.
CREATE TABLE IF NOT EXISTS address_pool (
  address TEXT PRIMARY KEY CHECK (address LIKE 'utest1%'),
  imported_at TEXT NOT NULL,
  allocated_invoice_id TEXT UNIQUE,
  allocated_at TEXT
);
-- Completeness of each check-run collection (what was observed, not what was assumed).
CREATE TABLE IF NOT EXISTS collection_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  review_id TEXT NOT NULL REFERENCES reviews(id),
  collector_version TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  filter TEXT,
  pages_fetched INTEGER NOT NULL,
  runs_observed INTEGER NOT NULL,
  total_count INTEGER,
  complete INTEGER NOT NULL CHECK (complete IN (0,1)),
  reason TEXT,
  mode TEXT NOT NULL,
  observed_at TEXT NOT NULL
);
-- Historical AI findings re-mapped to a revision's evidence. Original findings rows are never changed.
CREATE TABLE IF NOT EXISTS finding_revalidations (
  review_id TEXT NOT NULL REFERENCES reviews(id),
  finding_id TEXT NOT NULL REFERENCES findings(id),
  status TEXT NOT NULL CHECK (status IN ('carried_forward','stale')),
  evidence_map TEXT NOT NULL,
  unmapped_ids TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (review_id, finding_id)
);
-- Replay of POST requests that carry an Idempotency-Key.
-- ZCASH-012D Track D: append-only human records. A confirmation is one person's record, never a two-party agreement.
CREATE TABLE IF NOT EXISTS criteria_confirmations (
  id TEXT PRIMARY KEY,
  review_id TEXT NOT NULL REFERENCES reviews(id),
  criteria_commitment TEXT NOT NULL,
  confirmed_by TEXT NOT NULL,
  scope_statement TEXT NOT NULL,
  confirmed_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS criteria_confirmations_no_update BEFORE UPDATE ON criteria_confirmations
BEGIN SELECT RAISE(ABORT, 'criteria confirmations are append-only'); END;
CREATE TRIGGER IF NOT EXISTS criteria_confirmations_no_delete BEFORE DELETE ON criteria_confirmations
BEGIN SELECT RAISE(ABORT, 'criteria confirmations are append-only'); END;
CREATE TABLE IF NOT EXISTS evidence_challenges (
  id TEXT PRIMARY KEY,
  review_id TEXT NOT NULL REFERENCES reviews(id),
  criterion_id TEXT NOT NULL,
  disagreement TEXT NOT NULL,
  references_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open','reconsideration_requested','withdrawn')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  decision_id_at_creation TEXT,
  revision_review_id TEXT REFERENCES reviews(id)
);
CREATE TRIGGER IF NOT EXISTS evidence_challenges_frozen BEFORE UPDATE ON evidence_challenges
WHEN NEW.review_id IS NOT OLD.review_id OR NEW.criterion_id IS NOT OLD.criterion_id OR NEW.disagreement IS NOT OLD.disagreement
  OR NEW.references_json IS NOT OLD.references_json OR NEW.created_by IS NOT OLD.created_by OR NEW.created_at IS NOT OLD.created_at
BEGIN SELECT RAISE(ABORT, 'a challenge is immutable; only its status and linked revision change'); END;
CREATE TRIGGER IF NOT EXISTS evidence_challenges_no_delete BEFORE DELETE ON evidence_challenges
BEGIN SELECT RAISE(ABORT, 'challenges are never deleted'); END;
CREATE TABLE IF NOT EXISTS api_idempotency (
  scope TEXT NOT NULL,
  idem_key TEXT NOT NULL,
  status INTEGER NOT NULL,
  response TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (scope, idem_key)
);
`;
