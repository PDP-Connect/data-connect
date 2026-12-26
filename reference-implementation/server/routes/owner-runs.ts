// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// What a person's own agent (an owner bearer) can learn about syncs, and stop:
//
//   GET /v1/owner/runs/:runId                        how one sync went, and why
//   GET /v1/owner/connections/:connectionId/runs     the syncs of one connection, newest first
//   POST /v1/owner/runs/:runId/cancel               stop one sync that is running
//
// The answers come from the functions the signed-in pages use (`answerRunStatus`,
// the sync-history read and `stopRun`), so a page and an agent cannot disagree. The person
// is read from the checked token only. A run or a connection of someone else, one
// that was deleted and one that never existed get the same 404.
//
// Each request leaves one `owner_agent.run.*` audit event. It names the run in
// `object_id` and never in the event's run column: that column is what makes a run
// readable by a person, so an agent that asks for a stranger's run must not write it.

import { HistoryInputError } from "../../lib/history-query.ts";
import { resolveSyncCause, type SyncCauseEvidence } from "../../lib/sync-cause.ts";
import { readConnectionSyncs, type SyncEntry, type SyncMissing, syncMissing, type SyncOutcome } from "../../lib/sync-history.ts";
import type { PersonScope } from "../person-scope.ts";
import type { RunReader } from "../run-access.ts";
import { foreignConnectionAsUnknown, READABLE_CONNECTION_STATUSES } from "../stores/connector-instance-store.ts";
import { auditActorKind, buildAuditTrace, httpStatusForOperationError } from "./_owner-connection-helpers.ts";
import {
  assertRouteGuards,
  type ConnectorNamespace,
  type MiddlewareHandler,
  type PdppErrorFn,
  type RouteArg,
  type TraceContext,
} from "./_route-contract.ts";
import { answerRunStatus, type RunStatusBody, type RunStatusSources } from "./ref-run-status.ts";
import { cancelRefusal, respondToCancelOutcome, type RunCancelResult } from "./run-cancel.ts";

interface RouteRequest {
  readonly params: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, unknown>>;
  readonly tokenInfo?: {
    readonly client_id?: string | null;
    readonly client_name?: string | null;
    readonly pdpp_token_kind?: string | null;
    readonly scenario_id?: string | null;
    readonly subject_id?: string | null;
  } | null;
}

interface RouteResponse {
  json: (body: unknown) => unknown;
  status: (code: number) => RouteResponse;
}

type RouteHandler = (req: RouteRequest, res: RouteResponse) => unknown | Promise<unknown>;

interface AppLike {
  get: (path: string, ...args: RouteArg<RouteHandler>[]) => unknown;
  post: (path: string, ...args: RouteArg<RouteHandler>[]) => unknown;
}

export interface MountOwnerRunsContext extends RunStatusSources {
  /** Where the person's own pages are served, when it is known. Without it a page link is a path. */
  readonly consoleOrigin?: string | null;
  createTraceContext: (input?: { scenarioId?: string }) => TraceContext;
  emitSpineEvent: (event: Record<string, unknown>) => Promise<unknown>;
  ensureRequestId: (res: RouteResponse) => string;
  handleError: (res: unknown, err: unknown) => void;
  /** The person of the checked owner token. */
  ownerTokenScope: (req: RouteRequest) => PersonScope;
  pdppError: PdppErrorFn;
  /** Refuses a person who was removed or paused since the token was issued. */
  requireReadAuthority: MiddlewareHandler;
  requireToken: MiddlewareHandler;
  resolveOwnerConnectorNamespace: (
    req: unknown,
    connectorId: string | null,
    options: {
      readonly allowDefaultAccount: boolean;
      readonly allowStatuses: readonly string[];
      readonly connectorInstanceId: string;
      readonly ownerSubjectId: string;
    }
  ) => Promise<ConnectorNamespace>;
  setReferenceTraceId: (res: RouteResponse, traceId: string) => void;
  /** Stops a run that `canAccessRun` said is this reader's, whoever started it. */
  stopRun: (runId: string, reader: RunReader) => Promise<RunCancelResult>;
}

type RunOperation = "cancel" | "inspect" | "list";

interface AuditTarget {
  readonly connectionId?: string | null;
  readonly runId?: string | null;
}

interface Refusal {
  readonly code: string;
  readonly status: number;
}

async function emitRunAudit(
  ctx: MountOwnerRunsContext,
  req: RouteRequest,
  res: RouteResponse,
  operation: RunOperation,
  target: AuditTarget,
  refusal: Refusal | null
): Promise<void> {
  const trace = buildAuditTrace(ctx, req, res);
  const actorKind = auditActorKind(req);
  const clientId = req.tokenInfo?.client_id ?? null;
  const subject = req.tokenInfo?.subject_id ?? null;
  const outcome = refusal ? "failed" : "succeeded";
  await ctx.emitSpineEvent({
    actor_id: clientId ?? subject ?? actorKind,
    actor_type: actorKind,
    client_id: clientId,
    data: {
      actor_kind: actorKind,
      auth_token_kind: req.tokenInfo?.pdpp_token_kind ?? null,
      client_id: clientId,
      client_name: req.tokenInfo?.client_name ?? null,
      // Only for a request that was answered; `object_id` names what a refused one asked for.
      connection_id: refusal ? null : (target.connectionId ?? null),
      operation: `${operation}_run${operation === "list" ? "s" : ""}`,
      outcome,
      run_id: target.runId ?? null,
      ...(refusal ? { error: { code: refusal.code, http_status: refusal.status } } : {}),
    },
    event_type: `owner_agent.run.${operation}`,
    object_id: target.runId ?? target.connectionId ?? "unknown_run",
    object_type: target.runId ? "run" : "connection",
    request_id: trace.request_id,
    scenario_id: trace.scenario_id,
    status: outcome,
    subject_id: subject,
    subject_type: "subject",
    trace_id: trace.trace_id,
  });
}

/** A path id as the caller wrote it. One that is not valid URL encoding names nothing, so it stays as it is. */
function pathId(value: string | undefined): string {
  try {
    return decodeURIComponent(value ?? "");
  } catch {
    return value ?? "";
  }
}

function targetOf(req: RouteRequest): AuditTarget {
  return {
    connectionId: req.params.connectionId ? pathId(req.params.connectionId) : null,
    runId: req.params.runId ? pathId(req.params.runId) : null,
  };
}

/** Only a person's own full-access token passes. An app's token is refused, and the refusal is on record. */
function requireOwnerToken(ctx: MountOwnerRunsContext, operation: RunOperation): MiddlewareHandler {
  return async (...args: unknown[]) => {
    const [req, res, next] = args as [RouteRequest, RouteResponse, () => unknown];
    if (req.tokenInfo?.pdpp_token_kind === "owner") {
      await next();
      return;
    }
    await emitRunAudit(ctx, req, res, operation, targetOf(req), { code: "permission_error", status: 403 });
    ctx.pdppError(res, 403, "permission_error", "Owner token required");
  };
}

const STATUS_OF_OUTCOME: Record<SyncOutcome, string> = {
  could_not_start: "not_started",
  failed: "failed",
  finished: "completed",
  interrupted: "abandoned",
  stopped: "cancelled",
  syncing: "active",
};

/** The form of a stored reason that is a code. Anything else is free text and stays in the server. */
const REASON_CODE = /^[A-Za-z0-9_.:-]{1,80}$/;

interface AgentCause {
  /** What the person can do, in the words of the page's button. */
  readonly action: string | null;
  /** True when the sync cannot go on until the person does something. */
  readonly needs_person: boolean;
  /** The recorded code, for a program to compare. */
  readonly reason: string | null;
  readonly sentence: string;
}

/** The page's own sentence for why a sync stopped. The evidence chooses it and is never part of it. */
function agentCause(evidence: SyncCauseEvidence): AgentCause {
  // Neutral words, not "You stopped it": the reader is an agent, and `reason` says who stopped it.
  const cause = resolveSyncCause(evidence, "the data source");
  const { reason } = evidence;
  return {
    action: cause.action,
    needs_person: cause.needsPerson,
    reason: reason && REASON_CODE.test(reason) ? reason : null,
    sentence: cause.sentence.charAt(0).toUpperCase() + cause.sentence.slice(1),
  };
}

function entryCause(entry: SyncEntry): AgentCause | null {
  return entry.outcome === "finished" || entry.outcome === "syncing" ? null : agentCause(entry.evidence ?? {});
}

function agentSync(entry: SyncEntry): Record<string, unknown> {
  return {
    cause: entryCause(entry),
    completed_at: entry.completed_at,
    missing: entry.missing ?? [],
    object: "owner_run_summary",
    // PostgreSQL answers a 64-bit count as text.
    records: Number(entry.records),
    run_id: entry.id,
    started_at: entry.started_at,
    status: STATUS_OF_OUTCOME[entry.outcome],
    trigger: entry.trigger,
  };
}

/** Statuses of a sync that has not ended, so it can still be stopped. */
const STOPPABLE = new Set(["active", "leased", "starting_surface", "waiting_for_browser_surface"]);

/** Statuses with nothing to explain: still going, or ended well, or not known to have ended. */
const WITHOUT_CAUSE = new Set(["active", "completed", "deferred", "leased", "released", "starting_surface", "unknown", "waiting_for_browser_surface"]);

function statusCause(body: RunStatusBody): AgentCause | null {
  if (WITHOUT_CAUSE.has(body.status)) {
    return null;
  }
  const { failure } = body;
  const sourceMessage = failure?.connector_error_message ?? null;
  return agentCause({
    connector_error: sourceMessage || failure?.connector_error_recovery_hint
      ? { message: sourceMessage, recovery_hint: failure?.connector_error_recovery_hint }
      : null,
    error: sourceMessage ?? failure?.message ?? null,
    reason: failure?.reason ?? body.terminal_reason,
  });
}

function agentStatus(
  ctx: MountOwnerRunsContext,
  body: RunStatusBody,
  connection: string | null,
  entry: SyncEntry | null
): Record<string, unknown> {
  const id = encodeURIComponent(body.run_id);
  const page = `${(ctx.consoleOrigin ?? "").replace(/\/$/, "")}/sync-history/${id}`;
  const missing: SyncMissing[] = entry?.missing ?? syncMissing(body.known_gaps);
  return {
    // The stored history row says more than the run's last event; the page prefers it too.
    cause: (entry && !WITHOUT_CAUSE.has(body.status) ? entryCause(entry) : null) ?? statusCause(body),
    completed_at: body.completed_at,
    connection_id: connection,
    connector_id: body.connector_id,
    // The same two texts the sync page shows under its technical details.
    failure: body.failure ? { message: body.failure.message, source_message: body.failure.connector_error_message } : null,
    links: {
      page,
      ...(connection ? { runs: `/v1/owner/connections/${encodeURIComponent(connection)}/runs` } : {}),
      self: `/v1/owner/runs/${id}`,
      ...(STOPPABLE.has(body.status) ? { cancel: `/v1/owner/runs/${id}/cancel` } : {}),
    },
    missing,
    object: "owner_run",
    record_outcomes: body.record_outcomes,
    records: entry ? Number(entry.records) : null,
    run_id: body.run_id,
    started_at: body.started_at,
    status: body.status,
    trigger: entry?.trigger ?? null,
    waiting_for_person: body.waiting_for_person ? { ...body.waiting_for_person, answer_at: page } : null,
  };
}

function inspectRun(ctx: MountOwnerRunsContext): RouteHandler {
  return async (req, res) => {
    const target = targetOf(req);
    const runId = target.runId ?? "";
    try {
      const scope = ctx.ownerTokenScope(req);
      const answer = await answerRunStatus(ctx, { runId, scope });
      if (!answer.ok) {
        await emitRunAudit(ctx, req, res, "inspect", target, answer);
        return ctx.pdppError(res, answer.status, answer.code, answer.message, "run_id");
      }
      const connection = answer.connectionId ?? answer.body.connector_instance_id;
      const history = connection ? await readConnectionSyncs({ connection_id: connection, limit: 1, run_id: runId, scope }) : null;
      const body = agentStatus(ctx, answer.body, connection, history?.data[0] ?? null);
      await emitRunAudit(ctx, req, res, "inspect", { connectionId: connection, runId }, null);
      return res.json(body);
    } catch (err) {
      return refuse(ctx, req, res, "inspect", target, err);
    }
  };
}

function cancelRun(ctx: MountOwnerRunsContext): RouteHandler {
  return async (req, res) => {
    const target = targetOf(req);
    const runId = target.runId ?? "";
    try {
      const scope = ctx.ownerTokenScope(req);
      const result = (await ctx.canAccessRun(runId, scope))
        ? await ctx.stopRun(runId, scope)
        : { run_id: runId, status: "no_active_run" };
      await emitRunAudit(ctx, req, res, "cancel", target, cancelRefusal(runId, result));
      return respondToCancelOutcome(res, ctx, runId, result);
    } catch (err) {
      return refuse(ctx, req, res, "cancel", target, err);
    }
  };
}

function listRuns(ctx: MountOwnerRunsContext): RouteHandler {
  return async (req, res) => {
    const target = targetOf(req);
    const connectionId = target.connectionId ?? "";
    try {
      const scope = ctx.ownerTokenScope(req);
      try {
        // Every connection the person can still open: a paused or revoked one keeps its history.
        await ctx.resolveOwnerConnectorNamespace(req, null, {
          allowDefaultAccount: false,
          allowStatuses: READABLE_CONNECTION_STATUSES,
          connectorInstanceId: connectionId,
          ownerSubjectId: scope.personId,
        });
      } catch (err) {
        throw foreignConnectionAsUnknown(err, connectionId);
      }
      const { cursor, limit } = req.query ?? {};
      const page = await readConnectionSyncs({
        connection_id: connectionId,
        scope,
        ...(limit === undefined ? {} : { limit: Number(limit) }),
        ...(cursor === undefined ? {} : { cursor: String(cursor) }),
      });
      await emitRunAudit(ctx, req, res, "list", target, null);
      return res.json({
        connection_id: connectionId,
        data: page.data.map(agentSync),
        has_more: page.has_more,
        next_cursor: page.next_cursor,
        object: "list",
      });
    } catch (err) {
      return refuse(ctx, req, res, "list", target, err);
    }
  };
}

async function refuse(
  ctx: MountOwnerRunsContext,
  req: RouteRequest,
  res: RouteResponse,
  operation: RunOperation,
  target: AuditTarget,
  err: unknown
): Promise<unknown> {
  if (err instanceof HistoryInputError) {
    await emitRunAudit(ctx, req, res, operation, target, { code: "invalid_request", status: 400 });
    return ctx.pdppError(res, 400, "invalid_request", err.message);
  }
  const code = (err as { code?: unknown } | null)?.code;
  await emitRunAudit(ctx, req, res, operation, target, {
    code: typeof code === "string" ? code : "api_error",
    status: httpStatusForOperationError(err),
  });
  return ctx.handleError(res, err);
}

export function mountOwnerRuns(app: AppLike, ctx: MountOwnerRunsContext): void {
  assertRouteGuards("Owner run", ctx, ["requireToken", "requireReadAuthority", "ownerTokenScope", "stopRun"]);
  app.get(
    "/v1/owner/runs/:runId",
    ctx.requireToken,
    requireOwnerToken(ctx, "inspect"),
    ctx.requireReadAuthority,
    inspectRun(ctx)
  );
  app.get(
    "/v1/owner/connections/:connectionId/runs",
    ctx.requireToken,
    requireOwnerToken(ctx, "list"),
    ctx.requireReadAuthority,
    listRuns(ctx)
  );
  app.post(
    "/v1/owner/runs/:runId/cancel",
    ctx.requireToken,
    requireOwnerToken(ctx, "cancel"),
    ctx.requireReadAuthority,
    cancelRun(ctx)
  );
}
