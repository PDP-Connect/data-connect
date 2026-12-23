// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { PairwiseBindingProducerOptions } from "./pairwise-as-bindings.ts";

/**
 * What the pairwise identity paths may log about a failure. A storage driver error can carry the row it was
 * working on in its message, its cause or extra properties, and these paths work on per-person rows, so the
 * error object and message never reach the log. Only a class and a code from the fixed lists below do. A code
 * is checked by membership, never by shape: a string that merely looks like a code could be data. The server has
 * no shared helper for this: the neighbouring ones either redact a message by pattern (`sanitizeProjectionError`)
 * or are private to one module with that module's own code list (`safeNetworkErrorCode` in streaming/routes.ts).
 */
export interface LoggableErrorFields {
  errorClass: string;
  errorCode?: string;
}

const LOGGABLE_ERROR_CLASSES: ReadonlySet<string> = new Set([
  "AbortError",
  "DatabaseError",
  "Error",
  "RangeError",
  "SqliteError",
  "SyntaxError",
  "TypeError",
]);

// The driver codes worth seeing in a log: connection loss and refusal, timeouts, lock contention, the
// SQLSTATEs for a dropped or restarting server, a deadlock, a serialization failure, a unique violation and a missing
// table or column, and the SQLite general, busy, locked, disk and corruption results. Anything else is left out.
const LOGGABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
  "08P01",
  "23505",
  "40001",
  "40P01",
  "42703",
  "42P01",
  "53100",
  "53200",
  "53300",
  "55P03",
  "57014",
  "57P01",
  "57P02",
  "57P03",
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "ERR_SQLITE_ERROR",
  "EPIPE",
  "ETIMEDOUT",
  "SQLITE_BUSY",
  "SQLITE_CANTOPEN",
  "SQLITE_CONSTRAINT",
  "SQLITE_CORRUPT",
  "SQLITE_ERROR",
  "SQLITE_FULL",
  "SQLITE_IOERR",
  "SQLITE_LOCKED",
  "SQLITE_READONLY",
]);

/**
 * Writes one diagnostic line about pairwise work. A log sink that throws must not fail a start that is otherwise
 * usable, nor turn a handled backfill failure into an unhandled one, so the write is dropped when it throws.
 */
export function writePairwiseDiagnostic(write: () => void): void {
  try {
    write();
  } catch {
    // the line is lost; the work it described is not affected
  }
}

export function describeErrorForLog(err: unknown): LoggableErrorFields {
  const name = err instanceof Error ? err.name : "";
  const code = err instanceof Error ? (err as { code?: unknown }).code : undefined;
  return {
    errorClass: LOGGABLE_ERROR_CLASSES.has(name) ? name : "other",
    ...(typeof code === "string" && LOGGABLE_ERROR_CODES.has(code) ? { errorCode: code } : {}),
  };
}

interface ErrorLogger {
  error?: (record: Record<string, unknown>, message: string) => void;
}

const STATIC_CONNECTOR_ID = /^(?:https:\/\/registry\.pdpp\.dev\/connectors\/)?[a-z0-9][a-z0-9._-]{0,63}$/u;

export function pairwiseBindingLogHooks(
  logger: ErrorLogger
): Pick<PairwiseBindingProducerOptions, "onAttachError" | "onBackfillError" | "onOwnerSourceMissing"> {
  const loggedMissingSource = new Set<string>();
  return {
    onOwnerSourceMissing: (connectorId) => {
      if (loggedMissingSource.has(connectorId)) return;
      loggedMissingSource.add(connectorId);
      logger.error?.(
        STATIC_CONNECTOR_ID.test(connectorId) ? { connectorId } : {},
        "pairwise bindings: active owner connector declares no source"
      );
    },
    onAttachError: (_info, err, failure) => {
      const connectorId = failure?.connectorId;
      logger.error?.(
        {
          ...describeErrorForLog(err),
          ...(connectorId && STATIC_CONNECTOR_ID.test(connectorId) ? { connectorId } : {}),
          ...(failure ? { failureCode: `pairwise_${failure.stage}` } : {}),
        },
        "pairwise bindings: could not build one binding; the answer went on without it"
      );
    },
    onBackfillError: ({ connectorId, connectorInstanceId, ownerOrdinal }, err) => {
      logger.error?.(
        { connectorId, connectorInstanceId, ownerOrdinal, ...describeErrorForLog(err) },
        "pairwise bindings: could not record one owner's or instance's authority; the others went on"
      );
    },
  };
}
