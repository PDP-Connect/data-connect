// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { PairwiseBindingProducerOptions } from "./pairwise-as-bindings.ts";

/**
 * What the pairwise identity paths may log about a failure. A storage driver error can carry the row it was
 * working on in its message, its cause or extra properties, and these paths work on per-person rows, so the
 * error object and message never reach the log. Only a class from a fixed list and a code of the shape drivers
 * use for codes (SQLSTATE, ECONNRESET, SQLITE_BUSY) do. The server has no shared helper for this: the
 * neighbouring ones either redact a message by pattern (`sanitizeProjectionError`) or are private to one
 * module with that module's own code list (`safeNetworkErrorCode` in streaming/routes.ts).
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

// SQLSTATE ("23505", "08006") or an upper-case driver code ("ECONNRESET", "SQLITE_BUSY", "ERR_X").
const LOGGABLE_ERROR_CODE = /^(?:[0-9A-Z]{5}|[A-Z][A-Z0-9_]{2,39})$/;

export function describeErrorForLog(err: unknown): LoggableErrorFields {
  const name = err instanceof Error ? err.name : "";
  const code = err instanceof Error ? (err as { code?: unknown }).code : undefined;
  return {
    errorClass: LOGGABLE_ERROR_CLASSES.has(name) ? name : "other",
    ...(typeof code === "string" && LOGGABLE_ERROR_CODE.test(code) ? { errorCode: code } : {}),
  };
}

interface ErrorLogger {
  error?: (record: Record<string, unknown>, message: string) => void;
}

export function pairwiseBindingLogHooks(
  logger: ErrorLogger
): Pick<PairwiseBindingProducerOptions, "onAttachError" | "onBackfillError"> {
  return {
    onAttachError: (_info, err) => {
      logger.error?.(
        { ...describeErrorForLog(err) },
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
