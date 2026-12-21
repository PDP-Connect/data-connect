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
  instruction_id TEXT UNIQUE,
  accepted_at TEXT,
  effective_at TEXT,
  first_returned_at TEXT,
  receipt_reported_at TEXT,
  completed_reported_at TEXT,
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
`;
