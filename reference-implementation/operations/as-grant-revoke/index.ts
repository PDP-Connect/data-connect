// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Canonical `as.grant.revoke` operation.
 *
 * Owns the grant-revocation envelope semantics for `POST
 * /grants/:grantId/revoke`: the call into `revokeGrant` with the request-id
 * propagated as audit context, the trace-id surface for adapter header
 * propagation, and the canonical revocation response envelope, optionally with a saved owner deletion instruction.
 *
 * The host adapter owns Express plumbing, owner/client revoke
 * authorization (`requireRevokeAuth`), request-id ensure, and response
 * writing. Errors are still propagated unwrapped so the host's
 * `handleError` mapping (existing behavior) covers typed protocol errors.
 *
 * Boundary rules (see openspec/changes/complete-reference-operation-refactor):
 * - This module SHALL NOT import Fastify, Express, Next, SQLite, Postgres,
 *   raw SQL handles, server-internal route/auth modules, sandbox modules, or
 *   `process` / `process.env`.
 */

export interface AsGrantRevokeInput {
  readonly grantId: string;
  readonly requestId: string;
  /** Whose credential asked for it. */
  readonly endedBy: "owner" | "client";
  readonly ownerErasureSubjectId?: string;
  /** The owner answered that the app may keep the data. */
  readonly ownerKeeps?: boolean;
}

export interface AsGrantRevokeRevokeResult {
  readonly trace_id?: string | null;
  readonly [extra: string]: unknown;
}

export interface GrantDeletionInstruction {
  readonly instruction_id: string;
  readonly accepted_at: string;
  /** Null when the time from which it counts is not known. */
  readonly effective_at: string | null;
}

export interface AsGrantRevokeDependencies {
  revokeGrant: (
    grantId: string,
    context: { request_id: string; endedBy: "owner" | "client"; ownerErasureSubjectId?: string; ownerKeepGrantIds?: "all" }
  ) => Promise<AsGrantRevokeRevokeResult> | AsGrantRevokeRevokeResult;
  readCommittedInstruction?: (grantId: string) => Promise<GrantDeletionInstruction | undefined>;
  onReceiptReadFailed?: (error: unknown) => void;
}

export interface AsGrantRevokeOutput {
  readonly envelope: { readonly revoked: true; readonly instruction?: GrantDeletionInstruction };
  readonly traceId: string | null;
}

export async function executeAsGrantRevoke(
  input: AsGrantRevokeInput,
  deps: AsGrantRevokeDependencies
): Promise<AsGrantRevokeOutput> {
  const result = await deps.revokeGrant(input.grantId, {
    request_id: input.requestId,
    endedBy: input.endedBy,
    ...(input.ownerErasureSubjectId === undefined ? {} : { ownerErasureSubjectId: input.ownerErasureSubjectId }),
    ...(input.ownerKeeps && { ownerKeepGrantIds: "all" as const }),
  });
  let instruction: GrantDeletionInstruction | undefined;
  if (input.endedBy === "owner" && input.ownerErasureSubjectId !== undefined && deps.readCommittedInstruction) {
    try {
      instruction = await deps.readCommittedInstruction(input.grantId);
    } catch (error) {
      deps.onReceiptReadFailed?.(error);
    }
  }
  return {
    envelope: { revoked: true, ...(instruction && { instruction }) },
    // biome-ignore lint/suspicious/noUnnecessaryConditions: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
    traceId: result?.trace_id ?? null,
  };
}
