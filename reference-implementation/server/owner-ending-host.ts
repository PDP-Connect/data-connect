// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What `endOwnerAccess` needs from this server, for one person. Every route that ends access for its owner builds it
 * here, so they end grants, keep or delete their data and run the revoke hooks in the same way.
 */
import type { EndOwnerAccessDependencies, OwnerGrantRecord } from "../operations/as-owner-endings/index.ts";
import type { PersonScope } from "./person-scope.ts";
import { readOwnerGrantLifecycles } from "./stores/grant-lifecycle-storage.ts";

export interface OwnerEndingHost {
  listOwnerGrants: (scope: PersonScope) => Promise<readonly OwnerGrantRecord[]>;
  readSavedAnswers?: typeof readOwnerGrantLifecycles;
  endAccess: (
    scope: PersonScope,
    ids: { grantIds: readonly string[]; packageIds: readonly string[] },
    context: { endedBy: "owner"; request_id?: string; ownerErasureSubjectId?: string; ownerErasureGrantIds?: readonly string[]; ownerKeepGrantIds?: readonly string[] }
  ) => Promise<{ ended_grant_ids: string[]; ended_package_ids?: string[]; event_failures?: unknown[] }>;
  applyRevokeSideEffects: (id: string) => Promise<void>;
  warn: (error: unknown, message: string) => void;
}

export function ownerEndingDependencies(
  host: OwnerEndingHost,
  scope: PersonScope,
  requestId?: string | null,
  onEnded?: (ended: { grantIds: readonly string[]; packageIds: readonly string[] }) => void
): EndOwnerAccessDependencies {
  const failed = (error: unknown, message: string, extra: Record<string, string> = {}) =>
    // Only the kind of failure: its message or body can carry token or provider detail.
    host.warn({ error_class: error instanceof Error ? error.name : typeof error, ...extra }, message);
  return {
    listOwnerGrants: () => host.listOwnerGrants(scope),
    readCommittedAnswers: (grantIds) => (host.readSavedAnswers ?? readOwnerGrantLifecycles)(grantIds, scope),
    onReceiptReadFailed: (error) => failed(error, "access ended but the deletion receipt could not be read"),
    onRecheckFailed: (error) => failed(error, "access ended but the check for later approvals failed"),
    endAccess: async ({ grantIds, packageIds, eraseGrantIds, keepGrantIds }) => {
      const ended = await host.endAccess(
        scope,
        { grantIds, packageIds },
        {
          endedBy: "owner",
          ...(keepGrantIds?.length && { ownerKeepGrantIds: keepGrantIds }),
          ...(requestId && { request_id: requestId }),
          ...(eraseGrantIds.length > 0 && {
            ownerErasureSubjectId: scope.personId,
            ownerErasureGrantIds: eraseGrantIds,
          }),
        }
      );
      onEnded?.({ grantIds: ended.ended_grant_ids, packageIds: ended.ended_package_ids ?? [] });
      // The access has ended. A failed audit write or hook is logged and never reported as a failed ending.
      for (const failure of ended.event_failures ?? []) {
        host.warn(failure, "access ended but an audit event was not written");
      }
      for (const id of ended.ended_grant_ids) {
        try {
          await host.applyRevokeSideEffects(id);
        } catch (error) {
          failed(error, "access ended but a grant's revoke hook failed", { grant_id: id });
        }
      }
    },
  };
}
