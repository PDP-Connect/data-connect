// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Canonical `as.dcr.delete` operation.
 *
 * Owns RFC 7592-style client-deletion semantics for `DELETE
 * /oauth/register/:clientId`: client-id parameter resolution, acting-subject
 * derivation from the owner session, the cascading delete via the host
 * capability, and HTTP status mapping for the typed error codes
 * (`not_found` → 404, `forbidden` → 403, `client_in_use` and `access_changed` → 409,
 * `temporarily_unavailable` → 503, others → 400).
 *
 * The host adapter owns owner-session enforcement, request-id/trace-id
 * emission, and response writing.
 *
 * Boundary rules (see openspec/changes/complete-reference-operation-refactor):
 * - This module SHALL NOT import Fastify, Express, Next, SQLite, Postgres,
 *   raw SQL handles, server-internal route/auth modules, sandbox modules, or
 *   `process` / `process.env`.
 */

export interface DcrDeleteInput {
  /** Acting subject id (owner session sub or default placeholder). */
  readonly actingSubjectId: string;
  /** Already URL-decoded client id from the path parameter. */
  readonly clientId: string;
  /** Keep or delete for each of the person's permissions of this app. */
  readonly dispositions?: Readonly<Record<string, unknown>>;
  readonly requestId: string;
  readonly traceId: string;
}

export interface DcrDeleteDependencies {
  deleteRegisteredClient: (
    clientId: string,
    context: {
      actingSubjectId: string;
      dispositions?: Readonly<Record<string, unknown>>;
      requestId: string;
      traceId: string;
    }
  ) => Promise<void> | void;
}

export interface DcrDeleteSuccessOutcome {
  readonly outcome: "success";
  readonly status: 204;
}

export interface DcrDeleteFailureOutcome {
  readonly errorCode: string;
  readonly errorMessage: string;
  readonly outcome: "failure";
  readonly status: number;
}

export type DcrDeleteOutcome = DcrDeleteSuccessOutcome | DcrDeleteFailureOutcome;

function mapErrorStatus(code: string): number {
  if (code === "not_found") {
    return 404;
  }
  if (code === "forbidden") {
    return 403;
  }
  if (code === "client_in_use" || code === "access_changed") {
    return 409;
  }
  if (code === "temporarily_unavailable") {
    return 503;
  }
  return 400;
}

export async function executeAsDcrDelete(
  input: DcrDeleteInput,
  deps: DcrDeleteDependencies
): Promise<DcrDeleteOutcome> {
  try {
    await deps.deleteRegisteredClient(input.clientId, {
      actingSubjectId: input.actingSubjectId,
      ...(input.dispositions && { dispositions: input.dispositions }),
      requestId: input.requestId,
      traceId: input.traceId,
    });
    return { outcome: "success", status: 204 };
  } catch (err) {
    // biome-ignore lint/suspicious/noUnnecessaryConditions: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
    const errCode = (err as { code?: string })?.code || "invalid_request";
    // biome-ignore lint/suspicious/noUnnecessaryConditions: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
    const errMessage = (err as { message?: string })?.message || "Client deletion rejected";
    return {
      errorCode: errCode,
      errorMessage: errMessage,
      outcome: "failure",
      status: mapErrorStatus(errCode),
    };
  }
}
