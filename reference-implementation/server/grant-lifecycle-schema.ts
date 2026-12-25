// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Shared additive schema for SQLite and PostgreSQL bootstrap. No existing grant or credential is
 * reclassified by this migration. The first ending and unresolved lifecycle bindings outlive ordinary
 * spendable grants and credentials, so there is deliberately no cascade from those tables.
 */
export const GRANT_LIFECYCLE_SCHEMA = `
CREATE TABLE IF NOT EXISTS pdpp_lifecycle_grants (
  grant_id TEXT PRIMARY KEY NOT NULL,
  subject_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  ended_at TEXT,
  ending TEXT CHECK (ending IN ('revoked', 'expired')),
  ended_by TEXT CHECK (ended_by IN ('owner', 'client', 'server')),
  ended_reason TEXT CHECK (ended_reason IN ('client_security_changed', 'person_access_ended', 'approval_not_completed')),
  owner_kept_at TEXT,
  instruction_id TEXT UNIQUE,
  accepted_at TEXT,
  effective_at TEXT,
  first_returned_at TEXT,
  receipt_reported_at TEXT,
  completed_reported_at TEXT,
  receipt_recorded_at TEXT,
  completed_recorded_at TEXT,
  UNIQUE (grant_id, subject_id, client_id),
  UNIQUE (instruction_id, subject_id),
  CHECK ((ended_at IS NULL) = (ending IS NULL)),
  CHECK ((instruction_id IS NULL) = (accepted_at IS NULL)),
  CHECK (instruction_id IS NOT NULL OR (effective_at IS NULL AND first_returned_at IS NULL AND receipt_reported_at IS NULL AND completed_reported_at IS NULL))
);

CREATE TABLE IF NOT EXISTS pdpp_lifecycle_retained_reports (
  report_id TEXT PRIMARY KEY NOT NULL,
  instruction_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  arrived_at TEXT NOT NULL,
  reported_at TEXT NOT NULL,
  retained_until TEXT NOT NULL,
  retention_basis TEXT,
  retention_scope TEXT,
  FOREIGN KEY (instruction_id, subject_id) REFERENCES pdpp_lifecycle_grants(instruction_id, subject_id)
);
CREATE INDEX IF NOT EXISTS idx_lifecycle_report_instruction ON pdpp_lifecycle_retained_reports(instruction_id, arrived_at, report_id);

CREATE TABLE IF NOT EXISTS pdpp_lifecycle_credentials (
  token_digest TEXT PRIMARY KEY NOT NULL CHECK (length(token_digest) = 64 AND token_digest = lower(token_digest)),
  subject_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  token_kind TEXT NOT NULL CHECK (token_kind IN ('access_token', 'refresh_token', 'recovery_token')),
  disabled_at TEXT,
  UNIQUE (token_digest, subject_id, client_id)
);

CREATE TABLE IF NOT EXISTS pdpp_lifecycle_credential_grants (
  token_digest TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  PRIMARY KEY (token_digest, grant_id),
  FOREIGN KEY (token_digest, subject_id, client_id) REFERENCES pdpp_lifecycle_credentials(token_digest, subject_id, client_id),
  FOREIGN KEY (grant_id, subject_id, client_id) REFERENCES pdpp_lifecycle_grants(grant_id, subject_id, client_id)
);

CREATE TABLE IF NOT EXISTS pdpp_lifecycle_recovery_codes (
  code_digest TEXT PRIMARY KEY NOT NULL CHECK (length(code_digest) = 64 AND code_digest = lower(code_digest)),
  subject_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  expires_ms BIGINT NOT NULL,
  consumed_ms BIGINT,
  approval_json TEXT NOT NULL
);
`;
/** Record the first provable ending as part of the canonical grant status UPDATE. */
export const SQLITE_GRANT_FIRST_ENDING_SCHEMA = `
CREATE TRIGGER IF NOT EXISTS pdpp_remember_grant_first_ending
AFTER UPDATE OF status ON grants
WHEN OLD.status <> 'revoked' AND NEW.status = 'revoked'
BEGIN
  SELECT RAISE(ABORT, 'lifecycle grant identity differs')
   WHERE EXISTS (SELECT 1 FROM pdpp_lifecycle_grants
                  WHERE grant_id = NEW.grant_id AND (subject_id <> NEW.subject_id OR client_id <> NEW.client_id));
  INSERT INTO pdpp_lifecycle_grants (grant_id, subject_id, client_id, ending, ended_at)
  SELECT NEW.grant_id, NEW.subject_id, NEW.client_id,
         CASE WHEN OLD.expires_at IS NOT NULL AND julianday(OLD.expires_at) IS NULL THEN NULL
              WHEN julianday(OLD.expires_at) <= julianday('now') THEN 'expired' ELSE 'revoked' END,
         CASE WHEN OLD.expires_at IS NOT NULL AND julianday(OLD.expires_at) IS NULL THEN NULL
              WHEN julianday(OLD.expires_at) <= julianday('now') THEN OLD.expires_at
              ELSE strftime('%Y-%m-%dT%H:%M:%fZ', 'now') END
   WHERE TRUE
  ON CONFLICT (grant_id) DO UPDATE SET ending = excluded.ending, ended_at = excluded.ended_at
    WHERE pdpp_lifecycle_grants.ending IS NULL;
END;
`;

const POSTGRES_GRANT_FIRST_ENDING_BODY = `
DECLARE
  observed_at timestamptz := date_trunc('milliseconds', clock_timestamp());
  expiry timestamptz;
  first_ending text;
  first_ended_at text;
BEGIN
  IF EXISTS (SELECT 1 FROM pdpp_lifecycle_grants
              WHERE grant_id = NEW.grant_id AND (subject_id <> NEW.subject_id OR client_id <> NEW.client_id)) THEN
    RAISE EXCEPTION 'lifecycle grant identity differs';
  END IF;
  IF OLD.expires_at IS NOT NULL AND OLD.expires_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$' THEN
    BEGIN
      expiry := OLD.expires_at::timestamptz;
    EXCEPTION WHEN data_exception THEN
      expiry := NULL;
    END;
  END IF;
  IF OLD.expires_at IS NULL OR expiry IS NOT NULL THEN
    IF expiry IS NOT NULL AND expiry <= observed_at THEN
      first_ending := 'expired';
      first_ended_at := OLD.expires_at;
    ELSE
      first_ending := 'revoked';
      first_ended_at := to_char(observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
    END IF;
  END IF;
  INSERT INTO pdpp_lifecycle_grants (grant_id, subject_id, client_id, ending, ended_at)
  VALUES (NEW.grant_id, NEW.subject_id, NEW.client_id, first_ending, first_ended_at)
  ON CONFLICT (grant_id) DO UPDATE SET ending = excluded.ending, ended_at = excluded.ended_at
    WHERE pdpp_lifecycle_grants.ending IS NULL;
  RETURN NEW;
END;
`;

/** Compared with the installed function at startup, so an up-to-date database replaces nothing. */
export const POSTGRES_GRANT_FIRST_ENDING_FUNCTION = {
  argNames: null,
  body: POSTGRES_GRANT_FIRST_ENDING_BODY,
  createSql: `CREATE OR REPLACE FUNCTION pdpp_remember_grant_first_ending() RETURNS trigger
LANGUAGE plpgsql AS $pdpp$${POSTGRES_GRANT_FIRST_ENDING_BODY}$pdpp$`,
  identityArgs: "",
  language: "plpgsql",
  name: "pdpp_remember_grant_first_ending",
  returnType: "trigger",
  strict: false,
  volatility: "v",
} as const;

/** Run after the function exists. Creates the trigger only when it is missing. */
export const POSTGRES_GRANT_FIRST_ENDING_TRIGGER_SCHEMA = `
DO $pdpp$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'grants'::regclass AND tgname = 'pdpp_remember_grant_first_ending') THEN
    CREATE TRIGGER pdpp_remember_grant_first_ending AFTER UPDATE OF status ON grants
    FOR EACH ROW WHEN (OLD.status <> 'revoked' AND NEW.status = 'revoked')
    EXECUTE FUNCTION pdpp_remember_grant_first_ending();
  END IF;
END;
$pdpp$;
`;
