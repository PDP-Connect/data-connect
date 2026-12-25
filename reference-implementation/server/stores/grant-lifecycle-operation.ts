// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Who may ask about a grant, and what the server answers (Core section 7, grant lifecycle operation).
 *
 * The rules are written once, as generators that yield the statements they need. SQLite runs a generator inside one
 * write transaction; PostgreSQL awaits each step inside one transaction. Both read the same store that revocation
 * commits to before it is acknowledged, so an answer always includes every acknowledged ending.
 */
import type {
  LifecycleAction,
  LifecycleCredential,
  LifecycleDependencies,
  LifecycleEntry,
  LifecycleReport,
  LifecycleRequest,
} from "../../operations/as-grant-lifecycle/index.ts";
import { accessTokenIdOf, digestOfAccessTokenId } from "../../lib/access-token-id.ts";
import { exec, getMany, getOne, MAX_PAGE_LIMIT, referenceQueries, writeTransaction } from "../../lib/db.ts";
import { endGrantInPostgresTransaction, endGrantInSqliteTransaction, generateId } from "../auth.ts";
import { classifyGrantDeadline, isGrantLive } from "../grant-lifecycle.ts";
import {
  lifecycleCredentialDigest,
  lifecycleRefreshDigest,
  recordPostgresLifecycleCredential,
  recordSqliteLifecycleCredential,
} from "./grant-lifecycle-credentials.ts";
import { hashOAuthRefreshToken } from "../oauth-substrate/primitives.ts";
import { isPostgresStorageBackend, type PostgresTransactionClient, withPostgresTransaction } from "../postgres-storage.ts";
import type { MutationQuery, ReadManyQuery, ReadOneQuery } from "../queries/index.ts";

/** Core: use stops no later than 48 hours after an erasure instruction takes effect. */
const STOP_USE_MS = 48 * 60 * 60 * 1000;
const RETRY_SECONDS = 300;

type Value = string | number | null;
type Step =
  | { readonly kind: "lock-instruction"; readonly grantId: string; readonly subjectId: string; readonly instructionId: string }
  | { readonly kind: "one"; readonly query: ReadOneQuery; readonly params: readonly Value[] }
  | { readonly kind: "run"; readonly query: MutationQuery; readonly params: readonly Value[] }
  | { readonly kind: "all"; readonly query: ReadManyQuery; readonly key: string }
  | { readonly kind: "adopt"; readonly credential: Parameters<typeof recordSqliteLifecycleCredential>[0] }
  | { readonly kind: "erase"; readonly grantId: string; readonly subjectId: string };
export type Work<Result> = Generator<Step, Result, unknown>;

export interface CoverageRow extends Record<string, unknown> {
  client_id: string;
  current_status: string | null;
  disabled_at: string | null;
  expires_at: string | null;
  grant_id: string;
  token_kind: "access_token" | "refresh_token" | "recovery_token";
}
interface GrantRow {
  accepted_at: string | null;
  access_mode: string | null;
  consumed: number | boolean | null;
  current_status: string | null;
  effective_at: string | null;
  ended_at: string | null;
  ending: "revoked" | "expired" | null;
  expires_at: string | null;
  instruction_id: string | null;
  subject_id: string;
  window_ends_at: string | null;
}
export interface TokenRow {
  client_id: string;
  ended: number;
  expires_at: string | null;
  grant_id: string | null;
  package_id: string | null;
  subject_id: string;
}

interface Presented extends LifecycleCredential {
  readonly clientId: string;
  readonly token?: string;
}

const LOOKUP = referenceQueries.authGrantLifecycleLookupByDigest;
const TOO_MANY = "Lifecycle credential covers too many grants to read at once";
const numbered = (sql: string): string => {
  let index = 0;
  return sql.replaceAll("?", () => `$${++index}`);
};

export function* one<Row>(query: ReadOneQuery, params: readonly Value[]): Work<Row | null> {
  return ((yield { kind: "one", query, params }) as Row | null) ?? null;
}
export function* run(query: MutationQuery, params: readonly Value[]): Work<void> {
  yield { kind: "run", query, params };
}
function* coverageOf(token: string): Work<readonly CoverageRow[]> {
  return (yield { key: digestOfAccessTokenId(yield* storedTokenId(token)), kind: "all", query: LOOKUP }) as readonly CoverageRow[];
}

function sqliteStep(step: Step): unknown {
  switch (step.kind) {
    case "lock-instruction":
      // writeTransaction already serializes this read against competing report writers.
      return null;
    case "one":
      return getOne(step.query, step.params);
    case "run":
      return exec(step.query, step.params);
    case "all": {
      const page = getMany<Record<string, unknown>>(step.query, [step.key], { limit: MAX_PAGE_LIMIT });
      if (page.truncated) throw new Error(TOO_MANY);
      return page.rows;
    }
    case "adopt":
      return recordSqliteLifecycleCredential(step.credential);
    default:
      return endGrantInSqliteTransaction(step.grantId, step.subjectId, "client");
  }
}

async function postgresStep(client: PostgresTransactionClient, step: Step): Promise<unknown> {
  switch (step.kind) {
    case "lock-instruction": {
      // Lock in a separate statement, so the next read sees the preceding writer's commit.
      const lock = await client.query(
        "SELECT grant_id FROM pdpp_lifecycle_grants WHERE grant_id = $1 AND subject_id = $2 AND instruction_id = $3 FOR NO KEY UPDATE",
        [step.grantId, step.subjectId, step.instructionId]
      );
      if (lock.rows.length !== 1) throw new LifecycleHistoryUnavailable();
      return null;
    }
    case "one":
      return (await client.query(numbered(step.query.sql), [...step.params])).rows[0] ?? null;
    case "run":
      return await client.query(numbered(step.query.sql), [...step.params]);
    case "all": {
      const { rows } = await client.query(numbered(step.query.sql), [step.key, MAX_PAGE_LIMIT + 1]);
      if (rows.length > MAX_PAGE_LIMIT) throw new Error(TOO_MANY);
      return rows;
    }
    case "adopt":
      return await recordPostgresLifecycleCredential(client, step.credential);
    default:
      return await endGrantInPostgresTransaction(client, step.grantId, step.subjectId, "client");
  }
}

export function inOneTransaction<Result>(work: () => Work<Result>): Promise<Result> {
  if (isPostgresStorageBackend()) {
    return withPostgresTransaction(async (client) => {
      const steps = work();
      let next = steps.next();
      while (!next.done) {
        // biome-ignore lint/performance/noAwaitInLoops: each statement depends on the one before it.
        next = steps.next(await postgresStep(client, next.value));
      }
      return next.value;
    });
  }
  return Promise.resolve().then(() => writeTransaction(() => {
    const steps = work();
    let next = steps.next();
    while (!next.done) next = steps.next(sqliteStep(next.value));
    return next.value;
  }));
}

/** The id of the stored access token a presented token stands for: the first one delivered, or a later one. */
export function* storedTokenId(token: string): Work<string> {
  const alias = yield* one<{ token_id: string }>(referenceQueries.authAccessTokenAliasesGetTokenId, [lifecycleCredentialDigest(token)]);
  return alias?.token_id ?? accessTokenIdOf(token);
}

/** The grants a token this server issued covers. A token issued before lifecycle records existed is recorded here. */
export function* identifyToken(token: string): Work<readonly CoverageRow[]> {
  const known = yield* coverageOf(token);
  if (known.length > 0) return known;
  const tokenId = yield* storedTokenId(token);
  const access = yield* one<TokenRow>(referenceQueries.authGrantLifecycleReadAccessToken, [tokenId]);
  const issued = access ?? (yield* one<TokenRow>(referenceQueries.authGrantLifecycleReadRefreshToken, [hashOAuthRefreshToken(token)]));
  if (!issued) return [];
  const kind = access ? "access_token" : "refresh_token";
  if (!(yield* adopt(issued, kind, digestOfAccessTokenId(tokenId)))) return [];
  return yield* coverageOf(token);
}

/** Records a token issued before lifecycle records existed. False when it names no grant. */
function* adopt(
  issued: Pick<TokenRow, "client_id" | "grant_id" | "package_id" | "subject_id">,
  kind: "access_token" | "refresh_token",
  tokenDigest: string
): Work<boolean> {
  const grantIds = issued.package_id === null
    ? [issued.grant_id].filter((id) => id !== null)
    : ((yield { key: issued.package_id, kind: "all", query: referenceQueries.authGrantLifecycleReadPackageGrants }) as readonly { grant_id: string }[])
        .map((member) => member.grant_id);
  if (grantIds.length === 0) return false;
  yield {
    kind: "adopt",
    credential: { clientId: issued.client_id, grantIds, kind, subjectId: issued.subject_id, tokenDigest },
  };
  return true;
}

/**
 * Records every token of one person that has no record yet, as `identifyToken` does when an app first asks. The purge
 * calls it before it deletes the tokens, so an app that asks only afterwards is still recognised.
 */
export function* recordPersonTokens(subjectId: string): Work<void> {
  const sources = [
    // A stored token id and a refresh-token hash carry the same digest the record is looked up by.
    { digest: digestOfAccessTokenId, kind: "access_token", query: referenceQueries.authGrantLifecycleReadNextSubjectAccessToken },
    { digest: lifecycleRefreshDigest, kind: "refresh_token", query: referenceQueries.authGrantLifecycleReadNextSubjectRefreshToken },
  ] as const;
  for (const { digest, kind, query } of sources) {
    let after = "";
    for (;;) {
      const row = yield* one<TokenRow & { stored_id: string }>(query, [subjectId, after]);
      if (!row) break;
      after = row.stored_id;
      const tokenDigest = digest(row.stored_id);
      const recorded = (yield { key: tokenDigest, kind: "all", query: LOOKUP }) as readonly unknown[];
      if (recorded.length === 0) yield* adopt(row, kind, tokenDigest);
    }
  }
}

/** Active access token, current refresh token, or recovery token. A retired token identifies a query and nothing more. */
export function* authenticatesWrite(token: string, coverage: readonly CoverageRow[], now: number): Work<boolean> {
  const kind = coverage[0]?.token_kind;
  if (kind === undefined || coverage[0]?.disabled_at != null) return false;
  if (kind === "recovery_token") return true;
  const row = kind === "access_token"
    ? yield* one<TokenRow>(referenceQueries.authGrantLifecycleReadAccessToken, [yield* storedTokenId(token)])
    : yield* one<TokenRow>(referenceQueries.authGrantLifecycleReadRefreshToken, [hashOAuthRefreshToken(token)]);
  if (!row || Number(row.ended) !== 0 || !isGrantLive("active", row.expires_at, now)) return false;
  return kind === "refresh_token" ||
    coverage.some((grant) => grant.current_status !== null && isGrantLive(grant.current_status, grant.expires_at, now));
}

/** The answer the record supports, or null when the record cannot show how the grant ended. */
function answerFrom(grantId: string, row: GrantRow, now: number): Extract<LifecycleEntry, { assessed_at: string }> | null {
  let state: { read_state: "active" | "window_closed" } | { read_state: "expired" | "revoked"; ended_at: string };
  if (row.ending !== null && row.ended_at !== null) {
    state = { ended_at: row.ended_at, read_state: row.ending };
  } else if (row.current_status !== "active") {
    return null;
  } else {
    const deadline = classifyGrantDeadline(row.expires_at, now);
    if (deadline === "indeterminate") return null;
    if (deadline === "expired") {
      state = { ended_at: row.expires_at as string, read_state: "expired" };
    } else {
      // A single_use grant has one read window: from its first access token's issue to that token's expiry.
      const consumed = row.access_mode === "single_use" && Boolean(Number(row.consumed));
      const open = row.window_ends_at !== null && isGrantLive("active", row.window_ends_at, now);
      state = { read_state: consumed && !open ? "window_closed" : "active" };
    }
  }
  // The app's own deletion report ends the grant after this request began, so the answer is assessed at that ending.
  const assessedAt = Math.max(now, "ended_at" in state ? Date.parse(state.ended_at) : now);
  const assessed = { assessed_at: new Date(assessedAt).toISOString(), grant_id: grantId, ...state };
  // An instruction the owner gave in advance takes effect when the grant ends.
  const effectiveAt = row.effective_at ?? ("ended_at" in state ? state.ended_at : null);
  if (row.instruction_id === null || row.accepted_at === null || effectiveAt === null) {
    return { ...assessed, held_data: "permitted" };
  }
  return {
    ...assessed,
    erasure: {
      accepted_at: row.accepted_at,
      effective_at: effectiveAt,
      instruction_id: row.instruction_id,
      stop_use_by: new Date(Date.parse(effectiveAt) + STOP_USE_MS).toISOString(),
    },
    held_data: "erase",
  };
}

function* recordReport(grantId: string, row: GrantRow, report: LifecycleReport, now: number): Work<number | undefined> {
  if (report.kind === "retained") {
    yield { grantId, instructionId: report.instructionId, kind: "lock-instruction", subjectId: row.subject_id };
    const match = yield* one<{ arrived_at: string }>(referenceQueries.authGrantLifecycleFindEqualRetainedReport, [
      report.instructionId, row.subject_id, report.reportedAt, report.retainedUntil,
      report.retentionBasis ?? null, report.retentionScope ?? null,
    ]);
    if (match) return Date.parse(match.arrived_at);
    yield* run(referenceQueries.authGrantLifecycleInsertRetainedReport, [
      generateId("ret"), report.instructionId, row.subject_id, new Date(now).toISOString(), report.reportedAt,
      report.retainedUntil, report.retentionBasis ?? null, report.retentionScope ?? null,
    ]);
    return;
  }
  const record = report.kind === "received"
    ? referenceQueries.authGrantLifecycleRecordReceived
    : referenceQueries.authGrantLifecycleRecordCompleted;
  yield* run(record, [new Date(now).toISOString(), report.reportedAt, grantId, row.subject_id]);
  return undefined;
}

class LifecycleHistoryUnavailable extends Error {}

function* assess(
  grantIds: readonly string[],
  action: LifecycleAction,
  presented: Presented,
  now: number,
): Work<{ entries: Map<string, LifecycleEntry>; ended: string[] }> {
  const { clientId, token } = presented;
  const coverage = token === undefined ? undefined : yield* coverageOf(token);
  const mayWrite = presented.kind === "confidential" ||
    (token !== undefined && coverage !== undefined && (yield* authenticatesWrite(token, coverage, now)));
  const entries = new Map<string, LifecycleEntry>();
  const ended: string[] = [];
  const read = (grantId: string) => one<GrantRow>(referenceQueries.authGrantLifecycleReadGrant, [grantId, clientId]);

  for (const grantId of new Set(grantIds)) {
    yield* run(referenceQueries.authGrantLifecycleAdoptGrant, [grantId, clientId]);
    let row = yield* read(grantId);
    if (!row || (coverage && !coverage.some((grant) => grant.grant_id === grantId))) {
      entries.set(grantId, { error: "invalid_grant", grant_id: grantId });
      continue;
    }
    let replayedAt: number | undefined;
    if (action.kind !== "query") {
      if (!mayWrite) {
        entries.set(grantId, { error: "current_authentication_required", grant_id: grantId });
        continue;
      }
      if (action.kind === "delete") {
        const changed = yield { grantId, kind: "erase", subjectId: row.subject_id };
        if (changed === true) ended.push(grantId);
        if (action.reportedAt !== undefined) {
          yield* run(referenceQueries.authGrantLifecycleRecordReceived, [
            new Date(now).toISOString(), action.reportedAt, grantId, row.subject_id,
          ]);
        }
      } else if (row.instruction_id !== action.instructionId) {
        entries.set(grantId, { error: "invalid_instruction", grant_id: grantId });
        continue;
      } else {
        replayedAt = yield* recordReport(grantId, row, action, now);
      }
      row = (yield* read(grantId)) as GrantRow;
    }
    // A retained report equal to the latest one gets the same assessment and does not record another delivery.
    const answer = answerFrom(grantId, row, replayedAt ?? now);
    // One transaction answers the whole request, so nothing is recorded as returned when any part cannot be answered.
    if (!answer) throw new LifecycleHistoryUnavailable();
    if (answer.held_data === "erase" && replayedAt === undefined) {
      yield* run(referenceQueries.authGrantLifecycleMarkReturned, [
        answer.assessed_at, answer.erasure.effective_at, grantId, row.subject_id,
      ]);
    }
    entries.set(grantId, answer);
  }
  return { ended, entries };
}

const invalidClient = { body: { error: "invalid_client" }, status: 401 } as const;
const missingCredential = {
  body: { error: "invalid_request", error_description: "token or client authentication is required" },
  status: 400,
} as const;
const invalidToken = { body: { error: "invalid_token" }, status: 401 } as const;

export interface GrantLifecycleContext {
  /** Verifies the app's signed assertion for this operation. Resolves to its client id, or throws. */
  readonly authenticateConfidentialClient: (request: LifecycleRequest) => Promise<string | null>;
  /** True when the app registered a key it must authenticate with, so a token alone does not identify it. */
  readonly clientMustAuthenticate: (clientId: string) => Promise<boolean>;
  /** Runs after commit, once for each grant this request ended. */
  readonly onGrantEnded: (grantId: string) => Promise<void>;
  readonly warnFollowUp?: (details: { error_class: string }, message: string) => void;
}

/** Only call after a successful commit. A follow-up is not part of the ending receipt. */
export async function notifyLifecycleEndings(
  ended: readonly string[],
  onGrantEnded: GrantLifecycleContext["onGrantEnded"],
  warn: (details: { error_class: string }, message: string) => void = console.warn,
): Promise<void> {
  for (const grantId of ended) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: preserve notification order.
      await onGrantEnded(grantId);
    } catch (error) {
      try {
        warn({ error_class: error instanceof Error ? error.name : typeof error }, "grant lifecycle ending saved but follow-up failed");
      } catch {
        // A logging failure also cannot change an already committed result.
      }
    }
  }
}

export function grantLifecycleDependencies(ctx: GrantLifecycleContext): LifecycleDependencies<Presented> {
  return {
    assessOrdered: async (grantIds, action, credential) => {
      let result: { entries: Map<string, LifecycleEntry>; ended: string[] };
      try {
        result = await inOneTransaction(() => assess(grantIds, action, credential, Date.now()));
      } catch (err) {
        const code = (err as { code?: unknown }).code;
        if (err instanceof LifecycleHistoryUnavailable || code === "grant_lifecycle_history_unavailable") {
          return { body: { error: "temporarily_unavailable" }, retryAfterSeconds: RETRY_SECONDS, status: 503 };
        }
        throw err;
      }
      await notifyLifecycleEndings(result.ended, ctx.onGrantEnded, ctx.warnFollowUp);
      return { grants: grantIds.map((id) => result.entries.get(id) as LifecycleEntry) };
    },
    authenticate: async (request) => {
      const { clientAssertion, clientAssertionType, clientId, token } = request;
      let confidentialId: string | null = null;
      if (clientAssertion !== undefined || clientAssertionType !== undefined) {
        try {
          confidentialId = await ctx.authenticateConfidentialClient(request);
        } catch {
          return invalidClient;
        }
        if (!confidentialId) return invalidClient;
        if (token === undefined) return { credential: { clientId: confidentialId, kind: "confidential" } };
      }
      if (token === undefined) return missingCredential;
      const [issued] = await inOneTransaction(() => identifyToken(token));
      const expected = confidentialId ?? clientId;
      if (!issued || issued.disabled_at !== null || (expected !== undefined && issued.client_id !== expected)) {
        return invalidToken;
      }
      if (confidentialId) return { credential: { clientId: confidentialId, kind: "confidential", token } };
      if (await ctx.clientMustAuthenticate(issued.client_id)) return invalidClient;
      return { credential: { clientId: issued.client_id, kind: "public", token } };
    },
  };
}
