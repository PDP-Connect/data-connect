// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * How an owner ends access: first a review of every grant the action covers, then one commit that carries a choice for
 * each of them. Nothing is chosen on the owner's behalf, and nothing is written until every choice is present.
 */
import {
  approvalDeletionReceiptWords,
  approvalEndingTerms,
  approvalRetention,
  approvalSentenceName,
} from "../../vendor/display/src/identity/approval-words.ts";
import type { OwnerGrantLifecycle } from "../../server/stores/grant-lifecycle-storage.ts";

export type OwnerEndingAction = "revoke" | "disconnect_client" | "decommission";
export type Disposition = "keep" | "delete";

export interface OwnerEndingInput {
  readonly action: OwnerEndingAction;
  readonly grant_ids?: readonly string[];
  readonly client_id?: string;
  /** Every id of one app that has several, set by the server when it removes the app. None of them may hold anything. */
  readonly client_ids?: readonly string[];
}

/** One grant of the owner, whatever its state. The host reads them all: a missing one would be a hidden ending. */
export interface OwnerGrantRecord {
  readonly grant_id: string;
  readonly client_id: string;
  readonly client_name: string | null;
  /** The active package that holds this grant's credential, if any. */
  readonly package_id: string | null;
  readonly source_id: string | null;
  readonly purpose_code: string | null;
  readonly issued_at: string;
  readonly access_mode: string;
  readonly read_state: OwnerGrantLifecycle["read_state"];
  readonly ended_at: string | null;
  readonly retention: { readonly max_duration: string; readonly on_expiry: string | null } | null;
  readonly erasure: OwnerGrantLifecycle["erasure"];
  readonly disposition?: OwnerGrantLifecycle["disposition"];
}

/** Where a decision about one grant's data stands, as the owner sees it before the server is shut down for good. */
export type DispositionStage = "offered" | "recorded" | "sent" | "receipt_reported";

export interface AffectedGrant {
  readonly grant_id: string;
  readonly client_id: string;
  readonly source_id: string | null;
  readonly purpose_code: string | null;
  readonly issued_at: string;
  readonly access_mode: string;
  readonly read_state: OwnerGrantRecord["read_state"];
  readonly ended_at: string | null;
  /** "end": this action ends the grant. "record": it ended before, and the action records the choice about its data. */
  readonly effect: "end" | "record";
  readonly disposition: "keep" | "delete" | null;
  /** Only unanswered grants need a choice. A recorded Keep can still be followed by Delete. */
  readonly disposition_required: boolean;
  readonly preselected: null;
  readonly stage: DispositionStage;
  readonly warning?: string;
  readonly statements?: readonly string[];
  readonly options: {
    readonly keep: {
      readonly statements: readonly string[];
      readonly retention_limit: OwnerGrantRecord["retention"];
      readonly allows_new_use: false;
      readonly independent_recipient_disclosure: false;
    };
    readonly delete: { readonly statements: readonly string[] };
  };
}

export class OwnerEndingError extends Error {
  readonly code: "invalid_request" | "not_found";
  /** `dispositions` when a grant in the action has no choice, so a caller can show the list again. */
  readonly param: "dispositions" | undefined;
  constructor(code: "invalid_request" | "not_found", message: string, param?: "dispositions") {
    super(message);
    this.name = "OwnerEndingError";
    this.code = code;
    this.param = param;
  }
}

export interface ReviewOwnerEndingDependencies {
  readonly listOwnerGrants: () => Promise<readonly OwnerGrantRecord[]> | readonly OwnerGrantRecord[];
}

export interface EndOwnerAccessDependencies extends ReviewOwnerEndingDependencies {
  /** One atomic commit for this owner. `eraseGrantIds` is the part of `grantIds` the owner asked to delete. */
  readonly endAccess: (ids: {
    readonly grantIds: readonly string[];
    readonly packageIds: readonly string[];
    readonly eraseGrantIds: readonly string[];
    readonly keepGrantIds?: readonly string[];
  }) => Promise<unknown>;
  /** Read the rows of the owner's answers after the ending transaction has returned: another answer may have come first. */
  readonly readCommittedAnswers?: (grantIds: readonly string[]) => Promise<ReadonlyMap<string, OwnerGrantLifecycle>>;
  /** A post-commit receipt read failed; that cannot undo the owner's choice. */
  readonly onReceiptReadFailed?: (error: unknown) => void;
  /** The ending is saved, but the read that looks for later approvals failed. */
  readonly onRecheckFailed: (error: unknown) => void;
}

const UNDELIVERED_DELETE =
  "The app has not received this delete request yet. If this server stops answering for good, the app cannot learn of it.";

function dispositionStage(erasure: OwnerGrantRecord["erasure"]): DispositionStage {
  if (erasure === null) return "offered";
  if (erasure.receipt_reported_at !== null || erasure.completion_reported_at !== null) return "receipt_reported";
  return erasure.sent_at === null ? "recorded" : "sent";
}

/** Not known to have ended. A grant whose state cannot be read counts, so it is never left out or taken for ended. */
const mayStillRead = (grant: OwnerGrantRecord) => grant.read_state === "active" || grant.read_state === "unknown";

/** The owner's grants the action covers. Ended grants stay in the set for as long as the app may still hold their data. */
function affected(input: OwnerEndingInput, all: readonly OwnerGrantRecord[]): readonly OwnerGrantRecord[] {
  const mayHoldData = (grant: OwnerGrantRecord) => mayStillRead(grant) || !grant.erasure?.completion_reported_at;
  if (input.action === "decommission") return all.filter(mayHoldData);
  if (input.action === "disconnect_client") {
    if (input.client_ids) {
      const ids = new Set(input.client_ids);
      return all.filter((grant) => ids.has(grant.client_id) && mayHoldData(grant));
    }
    if (!input.client_id) throw new OwnerEndingError("invalid_request", "client_id names the app to disconnect");
    const ofClient = all.filter((grant) => grant.client_id === input.client_id);
    if (ofClient.length === 0) throw new OwnerEndingError("not_found", "App not found");
    return ofClient.filter(mayHoldData);
  }
  const ids = new Set(input.grant_ids);
  if (ids.size === 0) throw new OwnerEndingError("invalid_request", "grant_id names at least one grant to end");
  const named = all.filter((grant) => ids.has(grant.grant_id));
  if (named.length !== ids.size) throw new OwnerEndingError("not_found", "Grant not found");
  return named;
}

function present(grant: OwnerGrantRecord): AffectedGrant {
  const app = approvalSentenceName(grant.client_name);
  const terms = approvalEndingTerms(app, [approvalRetention(app, grant.retention)], grant.retention ?? null);
  const stage = dispositionStage(grant.erasure);
  const disposition = grant.erasure !== null ? "delete" : grant.disposition ?? null;
  return {
    grant_id: grant.grant_id,
    client_id: grant.client_id,
    source_id: grant.source_id,
    purpose_code: grant.purpose_code,
    issued_at: grant.issued_at,
    access_mode: grant.access_mode,
    read_state: grant.read_state,
    ended_at: grant.ended_at,
    // A grant whose state cannot be read is ended like an active one: the owner's request is never refused for it.
    effect: mayStillRead(grant) ? "end" : "record",
    disposition,
    disposition_required: disposition === null,
    preselected: null,
    stage,
    ...(grant.erasure && { statements: approvalDeletionReceiptWords(approvalSentenceName(null), grant.erasure) }),
    ...(stage === "recorded" || stage === "sent" ? { warning: UNDELIVERED_DELETE } : {}),
    options: {
      keep: {
        statements: terms.keep,
        retention_limit: grant.retention,
        allows_new_use: false,
        independent_recipient_disclosure: false,
      },
      delete: { statements: terms.delete },
    },
  };
}

export async function reviewOwnerEnding(
  input: OwnerEndingInput,
  deps: ReviewOwnerEndingDependencies
): Promise<readonly AffectedGrant[]> {
  return affected(input, await deps.listOwnerGrants()).map(present);
}

export async function endOwnerAccess(
  input: OwnerEndingInput & { readonly dispositions: Readonly<Record<string, unknown>> },
  deps: EndOwnerAccessDependencies
) {
  const all = await deps.listOwnerGrants();
  const records = affected(input, all);
  const grants = records.map(present);
  const known = new Map(grants.map((grant) => [grant.grant_id, grant]));
  for (const [id, choice] of Object.entries(input.dispositions)) {
    const grant = known.get(id);
    if (!grant) throw new OwnerEndingError("invalid_request", `Grant ${id} is not part of this action`);
    if (choice !== "keep" && choice !== "delete") {
      throw new OwnerEndingError("invalid_request", `The choice for grant ${id} must be keep or delete`);
    }
    // A stale Keep for an already-deleted grant is a no-op, not a withdrawal.
  }
  const missing = grants.filter((grant) => grant.disposition_required && !Object.hasOwn(input.dispositions, grant.grant_id));
  if (missing.length > 0) {
    throw new OwnerEndingError(
      "invalid_request",
      `Choose keep or delete for each grant. Missing: ${missing.map((grant) => grant.grant_id).join(", ")}`,
      "dispositions"
    );
  }
  const eraseGrantIds = grants
    .filter((grant) => grant.disposition !== "delete" && input.dispositions[grant.grant_id] === "delete")
    .map((grant) => grant.grant_id);
  const keepGrantIds = grants
    .filter((grant) => grant.disposition === null && input.dispositions[grant.grant_id] === "keep")
    .map((grant) => grant.grant_id);
  const ending = new Set(grants.filter((grant) => grant.effect === "end").map((grant) => grant.grant_id));
  const grantIds = [...new Set([...ending, ...eraseGrantIds, ...keepGrantIds])];
  // A package's own credential ends with it once no grant in it can still be read.
  const packageIds = [...new Set(records.flatMap((grant) => grant.package_id ?? []))].filter((id) =>
    all.every((grant) => grant.package_id !== id || ending.has(grant.grant_id) || !mayStillRead(grant))
  );
  // A package whose members had all ended already still has its own credential to end.
  if (grantIds.length > 0 || packageIds.length > 0) await deps.endAccess({ grantIds, packageIds, eraseGrantIds, ...(keepGrantIds.length > 0 && { keepGrantIds }) });
  // An approval that landed after the review is not covered by the owner's choices, so the action says it is not done.
  // The endings are saved by now: a failed second read must not hide them, so it answers "not complete" as well.
  let complete = true;
  if (input.action !== "revoke") {
    try {
      complete = !affected(input, await deps.listOwnerGrants()).some(mayStillRead);
    } catch (error) {
      complete = false;
      deps.onRecheckFailed(error);
    }
  }
  const answered = grants.filter((grant) => Object.hasOwn(input.dispositions, grant.grant_id)).map((grant) => grant.grant_id);
  let stored: ReadonlyMap<string, OwnerGrantLifecycle> | undefined;
  if (answered.length > 0 && deps.readCommittedAnswers) {
    try {
      stored = await deps.readCommittedAnswers(answered);
    } catch (error) {
      deps.onReceiptReadFailed?.(error);
    }
  }
  const receipt = (id: string) => {
    const erasure = stored?.get(id)?.erasure;
    return erasure
      ? {
          instruction: {
            instruction_id: erasure.instruction_id,
            accepted_at: erasure.requested_at,
            effective_at: erasure.effective_at,
          },
        }
      : {};
  };
  const chosen = (grant: AffectedGrant) =>
    grant.disposition === "delete" || input.dispositions[grant.grant_id] === "delete" ? "delete" as const : "keep" as const;
  return {
    object: "access_ending_result" as const,
    complete,
    grants: grants.map((grant) => {
      const disposition = stored?.get(grant.grant_id)?.disposition ?? chosen(grant);
      return {
        grant_id: grant.grant_id,
        state: "recorded" as const,
        ...receipt(grant.grant_id),
        ended: grant.effect === "end",
        disposition,
        // What the review says of a delete, for a caller that chose it without reading the review.
        ...(disposition === "delete" && { statements: grant.options.delete.statements }),
      };
    }),
  };
}
