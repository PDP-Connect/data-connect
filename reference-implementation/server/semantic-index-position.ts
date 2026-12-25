// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * How far the index by meaning is for one stream, and when that may be trusted.
 *
 * Every save, change and delete of a record takes the stream's next version.
 * So "every record up to version N is done" is all a pass has to remember, and
 * what changed later is above N. (The word index does the same with its
 * `indexed_through_version`.)
 *
 * The position is in one of two rows:
 * - `semantic_search_meta`, the finished mark: the index is right up to there,
 *   and the next pass only reads what is above it.
 * - `semantic_search_backfill_progress`, while a full pass runs. It first reads
 *   the records, and then removes entries that no record stands behind;
 *   `cursor_key` is the last entry that this second step looked at.
 *
 * The cleanup of a stream that must have no entries has no position. It puts a
 * progress row in place with its first removal, so that no finished mark stands
 * beside entries that it removed.
 *
 * A pass changes entries only in a transaction that also finds its own position
 * still in the row (`isStillSaved`). A reset deletes the row, a new description
 * or another pass replaces it, and entries changed by something else clear the
 * position (the PostgreSQL triggers on `semantic_search_blob`; SQLite cannot
 * detect that). Each of these ends the pass.
 */

/** What an entry depends on besides its record. A position holds for one identity only. */
export interface SemanticIndexIdentity {
  readonly dimensions: number;
  readonly distanceMetric: string;
  readonly fieldsFingerprint: string;
  readonly modelId: string;
}

export interface SemanticPass {
  /** The queue revision of the full check that this pass (or the one before a catch-up) answered; -1 for none. */
  readonly checkedRevision: number;
  /** The last entry the removal step looked at; null before that step. */
  readonly cursorKey: string | null;
  /** A full pass is in the progress row; a catch-up moves the finished mark. */
  readonly full: boolean;
  /** Every record up to this version is done. */
  readonly version: number;
}

export type StoredRow = Readonly<Record<string, unknown>> | null | undefined;

export interface SemanticSavedRows {
  readonly meta: StoredRow;
  readonly progress: StoredRow;
}

/** `storage` names where the entries are: another place holds none of them. */
export function semanticIdentityKey(identity: SemanticIndexIdentity, storage: string): string {
  return JSON.stringify([
    identity.fieldsFingerprint,
    identity.modelId,
    identity.dimensions,
    identity.distanceMetric,
    storage,
  ]);
}

/**
 * The pass in the saved rows, or null when the rows hold no position for this
 * identity. The row's own columns must match too: a save writes them with new
 * entries before a full pass for a new description or model has run, and an
 * older server knows only those.
 */
function savedPass(rows: SemanticSavedRows, identity: SemanticIndexIdentity, storage: string): SemanticPass | null {
  // A progress row, also one of another identity, means that a full pass did not end: the finished mark is not true.
  const full = !!rows.progress;
  const row = rows.progress ?? rows.meta;
  if (
    !row ||
    row.fields_fingerprint !== identity.fieldsFingerprint ||
    row.model_id !== identity.modelId ||
    Number(row.dimensions) !== identity.dimensions ||
    row.distance_metric !== identity.distanceMetric ||
    row.indexed_identity !== semanticIdentityKey(identity, storage) ||
    row.indexed_through_version === null ||
    row.indexed_through_version === undefined
  ) {
    return null;
  }
  return {
    checkedRevision: Number(row.full_check_revision ?? -1),
    cursorKey: full && typeof row.cursor_key === "string" ? row.cursor_key : null,
    full,
    version: Number(row.indexed_through_version),
  };
}

/**
 * The pass to go on with, or null when all records must be read: no position
 * holds, the stream was reset (the position is ahead of its newest version), or
 * a full check is asked for that this pass did not answer.
 */
export function resumableSemanticPass(
  rows: SemanticSavedRows,
  identity: SemanticIndexIdentity,
  storage: string,
  newestVersion: number
): SemanticPass | null {
  const saved = savedPass(rows, identity, storage);
  const asked = (rows.progress ?? rows.meta)?.asked_check_revision ?? null;
  if (!saved || saved.version > newestVersion || (asked !== null && Number(asked) !== saved.checkedRevision)) {
    return null;
  }
  return saved;
}

/** Whether `pass` still stands in the rows as this pass left it. A full check asked for meanwhile comes after it. */
export function isStillSaved(
  pass: SemanticPass,
  rows: SemanticSavedRows,
  identity: SemanticIndexIdentity,
  storage: string
): boolean {
  const saved = savedPass(rows, identity, storage);
  return (
    saved !== null &&
    saved.full === pass.full &&
    saved.version === pass.version &&
    saved.cursorKey === pass.cursorKey &&
    saved.checkedRevision === pass.checkedRevision
  );
}
