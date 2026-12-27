// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// HTTP adapter for the reference-only owner run-handle status surface.
//
// One route:
//   GET /_ref/runs/:runId — owner-only, resolves a run identifier (the
//     handle returned by run-now 202 acks and scheduler projections) to its
//     current status for the run's WHOLE lifecycle:
//
//       - active: the controller's in-process active-run bookkeeping still
//         owns the run (registered before the 202 is returned, cleared when
//         the run settles);
//       - terminal: the run's most-recent terminal spine event
//         (`run.completed` / `run.failed` / `run.cancelled` /
//         `run.abandoned`), window-independent and durable;
//       - started-but-unresolved: a `run.started` event exists with no
//         terminal event and no in-process owner (e.g. the server died
//         mid-run and boot reconciliation has not landed yet) — reported as
//         `active` because no terminal event has been recorded;
//       - unknown: typed `not_found` 404 (never Express's default 404).
//
// This closes the "202 then 404" contract break from the vanished-run
// diagnosis (tmp/workstreams/vanished-run-diagnosis-2026-06-10.md): the
// `controller_active_runs` table is flight state only, so a fast-failing
// run was unresolvable seconds after its 202 unless the caller already knew
// the timeline envelope. Failure fields surfaced here are the typed,
// bounded values the runtime stamped on the terminal event (reason,
// failure origin, bounded messages) — the same owner-session posture and
// payload the `/_ref/runs/:runId/timeline` surface already exposes; no raw
// connector stderr, secrets, or tokens are added.
//
// Every body carries `record_outcomes`: whole-run rejected and unaccounted
// record totals summed in the database over all of the run's events (see
// `RunStatusRecordOutcomes`), so the answer is the same for active and
// finished runs and never depends on a timeline page.
//
// See openspec/changes/surface-run-handle-resolvability.

import type { RunPersonWait } from "../../lib/run-person-wait.ts";
import { type DisplayRecoveryHint, displayRecoveryHint } from "../../lib/sync-cause.ts";
import type { PersonScope } from "../person-scope.ts";
import type { ReadAuthority } from "../read-authority.ts";
import type { RunReader } from "../run-access.ts";
import type { MiddlewareHandler, PdppErrorFn } from "./_route-contract.ts";

interface RouteRequest {
  readonly ownerSession?: unknown;
  readonly readAuthority?: ReadAuthority;
  readonly params: Readonly<Record<string, string>>;
}

interface RouteResponse {
  json: (body: unknown) => unknown;
}

type RouteHandler = (req: RouteRequest, res: RouteResponse) => unknown | Promise<unknown>;

interface AppLike {
  get: (path: string, ...handlers: (MiddlewareHandler | RouteHandler)[]) => AppLike;
}

/** Structural slice of the controller's `ActiveRun` projection. */
export interface RunStatusActiveRun {
  readonly connector_id: string;
  readonly connector_instance_id: string;
  readonly run_id: string;
  readonly started_at: string;
  readonly trace_id: string;
}

export interface RunStatusController {
  findActiveRunByRunId: (runId: string) => RunStatusActiveRun | null;
}

/** Structural slice of `lib/spine.ts` `RunLifecycleEventSummary`. */
export interface RunStatusLifecycleEvent {
  readonly actor_id: string | null;
  readonly data: Readonly<Record<string, unknown>> | null;
  readonly event_type: string;
  readonly occurred_at: string | null;
  readonly status?: string | null;
  readonly trace_id: string | null;
}

export type RunStatusTerminalEvent = RunStatusLifecycleEvent & {
  readonly status: "completed" | "failed" | "cancelled" | "abandoned";
};

export type BrowserSurfaceRunStatus =
  | "cancelled"
  | "deferred"
  | "expired"
  | "leased"
  | "released"
  | "starting_surface"
  | "surface_failed"
  | "waiting_for_browser_surface";

/** Structural slice of `lib/spine.ts` `RunRecordOutcomes`. */
export interface RunStatusBatchOutcomes {
  readonly rejected_in_batches: number | null;
  readonly unaccounted_by_stream: Readonly<Record<string, number>>;
}

/** Structural slice of `lib/spine.ts` `RunKey`: a run is its id plus its owning connection. */
export interface RunStatusRunKey {
  readonly connectionId: string;
  readonly runId: string;
}

/** What an answer about one run is read from. Every read is for one person. */
export interface RunStatusSources {
  readonly controller: RunStatusController | null | undefined;
  /** Whole-run batch/evidence sums over every event of one run, read for one person (never a timeline page). */
  getRunRecordOutcomes: (key: RunStatusRunKey, scope: PersonScope) => Promise<RunStatusBatchOutcomes> | RunStatusBatchOutcomes;
  /**
   * Every lifecycle read below takes the person and the connection the route resolved for the run
   * (`null` only when no lifecycle event names one): a run is its id plus its connection, and it is
   * read only for the person who owns it.
   */
  getLatestRunEvent?: (
    runId: string,
    connectionId: string | null,
    scope: PersonScope
  ) => Promise<RunStatusLifecycleEvent | null> | RunStatusLifecycleEvent | null;
  getRunStartedEvent: (
    runId: string,
    scope: PersonScope,
    connectionId: string | null
  ) => Promise<RunStatusLifecycleEvent | null> | RunStatusLifecycleEvent | null;
  getRunTerminalEvent: (
    runId: string,
    scope: PersonScope,
    connectionId: string | null
  ) => Promise<RunStatusTerminalEvent | null> | RunStatusTerminalEvent | null;
  /**
   * The distinct connections with a lifecycle event for a run id, among the signed-in person's
   * (`lib/spine.ts` `listRunLifecycleConnectionIds`).
   */
  listRunConnectionIds: (runId: string, scope: PersonScope) => Promise<readonly string[]> | readonly string[];
  /** Whether the run is this reader's (`server/run-access.ts`). */
  canAccessRun: (runId: string, reader: RunReader) => Promise<boolean>;
  getActiveRunOwner: (runId: string) => string | null | undefined;
  /** The step a running sync waits for the person to do (`lib/run-person-wait.ts`). */
  getPersonWait?: (runId: string, scope: PersonScope) => Promise<RunPersonWait | null>;
}

export interface MountRefRunStatusContext extends RunStatusSources {
  /** The person the request signed in as; the lookups above that take a scope read only that person's connections. */
  ownerPersonScope: (req: RouteRequest) => PersonScope;
  handleError: (res: unknown, err: unknown) => void;
  pdppError: PdppErrorFn;
  requireOwnerSession: MiddlewareHandler;
  requireReadAuthority: MiddlewareHandler;
}

export interface RunStatusFailureSummary {
  readonly connector_error_message: string | null;
  readonly connector_error_recovery_hint?: DisplayRecoveryHint;
  readonly message: string | null;
  readonly origin: string | null;
  readonly reason: string | null;
}

export interface RunStatusBody {
  readonly completed_at: string | null;
  readonly connector_id: string | null;
  readonly connector_instance_id: string | null;
  readonly failure: RunStatusFailureSummary | null;
  /**
   * Passthrough of the terminal event's raw `known_gaps` / `known_gaps_summary`
   * payload — same fields the timeline route serves off the same event, but
   * resolved here via the window-independent `LIMIT 1` terminal-event query.
   * Absent when the run has no terminal event yet. The console normalizes
   * these via `run-gaps.ts#extractKnownGapsFromEventData`.
   */
  readonly known_gaps?: unknown;
  readonly known_gaps_summary?: unknown;
  readonly links: { readonly timeline: string };
  readonly object: "run_status";
  readonly record_outcomes: RunStatusRecordOutcomes;
  readonly run_id: string;
  readonly started_at: string | null;
  /**
   * `unknown`: a terminal event exists for the run id but names no connection and has no unique
   * trace link to this connection's start, so it is not this run's to claim and the run is not
   * reported as finished or as still going.
   */
  readonly status: "active" | "completed" | "failed" | "cancelled" | "abandoned" | "unknown" | BrowserSurfaceRunStatus;
  readonly terminal_reason: string | null;
  readonly trace_id: string | null;
  /** Present only while a running sync waits for the person. It never carries the question's text. */
  readonly waiting_for_person?: RunPersonWait;
}

/** The answer about one run: its status, or why there is none. A run of someone else is `not_found`, like one nobody has. */
export type RunStatusAnswer =
  | {
      readonly ok: true;
      readonly body: RunStatusBody;
      /** The connection the answer was read for. `body` names it only while the server is running the sync. */
      readonly connectionId: string | null;
    }
  | {
      readonly ok: false;
      readonly code: "not_found" | "run_ambiguous";
      readonly message: string;
      readonly status: 404 | 409;
    };

/**
 * Whole-run record outcomes, correct for active and finished runs and
 * independent of timeline paging. `permanently_rejected` is the count of
 * records the store rejected for good; it is absent when the server cannot
 * compute it (some batch events predate the count and no terminal total
 * exists), never 0. `unaccounted_by_stream` lists streams with a positive
 * count of records the connector could not account for.
 */
export interface RunStatusRecordOutcomes {
  readonly permanently_rejected?: number;
  readonly unaccounted_by_stream: Readonly<Record<string, number>>;
}

/** A run that never reached the connector has no record outcomes to report. */
const NO_RECORD_OUTCOMES: RunStatusRecordOutcomes = { unaccounted_by_stream: {} };

/**
 * The terminal event's total wins when present: it is the runtime's own sum
 * for the run. Otherwise fall back to the sum over the run's batch events.
 */
export function buildRecordOutcomes(
  batch: RunStatusBatchOutcomes,
  terminal: RunStatusLifecycleEvent | null
): RunStatusRecordOutcomes {
  const permanentlyRejected =
    readCount(terminal?.data ?? null, "records_permanently_rejected") ?? batch.rejected_in_batches;
  return {
    ...(permanentlyRejected === null ? {} : { permanently_rejected: permanentlyRejected }),
    unaccounted_by_stream: batch.unaccounted_by_stream,
  };
}

/** The run's connection is unknown, so no batch sum can be proven its own. */
const UNKNOWN_BATCH_OUTCOMES: RunStatusBatchOutcomes = { rejected_in_batches: null, unaccounted_by_stream: {} };

async function loadRecordOutcomes(
  ctx: RunStatusSources,
  runId: string,
  scope: PersonScope,
  connectionId: string | null,
  terminal: RunStatusLifecycleEvent | null
): Promise<RunStatusRecordOutcomes> {
  const batch = connectionId ? await ctx.getRunRecordOutcomes({ connectionId, runId }, scope) : UNKNOWN_BATCH_OUTCOMES;
  return buildRecordOutcomes(batch, terminal);
}

function timelineLink(runId: string): { timeline: string } {
  return { timeline: `/_ref/runs/${encodeURIComponent(runId)}/timeline` };
}

function readString(data: Readonly<Record<string, unknown>> | null, key: string): string | null {
  const value = data?.[key];
  return typeof value === "string" && value ? value : null;
}

function readCount(data: Readonly<Record<string, unknown>> | null, key: string): number | undefined {
  const value = data?.[key];
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function browserSurfaceProjection(event: RunStatusLifecycleEvent | null): Readonly<Record<string, unknown>> | null {
  const value = event?.data?.browser_surface;
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null;
}

function readBrowserSurfaceStatus(event: RunStatusLifecycleEvent | null): BrowserSurfaceRunStatus | null {
  const value = browserSurfaceProjection(event)?.browser_surface_status;
  return typeof value === "string" && value ? (value as BrowserSurfaceRunStatus) : null;
}

function readBrowserSurfaceReason(event: RunStatusLifecycleEvent | null): string | null {
  const value = browserSurfaceProjection(event)?.browser_surface_wait_reason;
  return typeof value === "string" && value ? value : null;
}

function readBrowserSurfaceConnectionId(event: RunStatusLifecycleEvent | null): string | null {
  const profileKey = browserSurfaceProjection(event)?.browser_surface_profile_key;
  if (typeof profileKey !== "string" || !profileKey) {
    return null;
  }
  const suffix = profileKey.split(":").at(-1);
  return suffix?.startsWith("cin_") ? suffix : null;
}

// Connector identity on spine-resolved runs: run lifecycle events stamp the
// connector id as `actor_id` and as `data.source.id` ({ kind: "connector" }).
function readConnectorId(event: RunStatusLifecycleEvent | null): string | null {
  if (!event) {
    return null;
  }
  if (event.actor_id) {
    return event.actor_id;
  }
  const source = event.data?.source;
  if (source && typeof source === "object" && !Array.isArray(source)) {
    // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
    const id = (source as Record<string, unknown>).id;
    if (typeof id === "string" && id) {
      return id;
    }
  }
  return null;
}

// Typed failure summary for failed/abandoned terminals. Values are the
// runtime-authored, bounded fields already persisted on the terminal spine
// event (`buildRunTerminalData` / the controller's launch-failure emit) —
// no new secret surface beyond what the timeline route serves.
//
// The summary never derives a diagnosis or a recovery action from the
// connector's error text, and it always keeps that text. Collection Profile
// 0.2.0, Section 5.5: a runtime MUST NOT infer a connector-requested action
// from `message` or an error code. Section 5.11: the connector's
// `DONE.error.message` stays visible to the owner.
function buildFailureSummary(terminal: RunStatusTerminalEvent): RunStatusFailureSummary | null {
  if (terminal.status !== "failed" && terminal.status !== "abandoned") {
    return null;
  }
  const displayHint = displayRecoveryHint(terminal.data?.connector_error_recovery_hint);
  return {
    connector_error_message: readString(terminal.data, "connector_error_message"),
    ...(displayHint ? { connector_error_recovery_hint: displayHint } : {}),
    message: readString(terminal.data, "failure_message") ?? readString(terminal.data, "message"),
    origin: readString(terminal.data, "failure_origin"),
    reason: readString(terminal.data, "reason") ?? readString(terminal.data, "failure_reason"),
  };
}

export function buildTerminalRunStatusBody(
  runId: string,
  terminal: RunStatusTerminalEvent,
  started: RunStatusLifecycleEvent | null,
  recordOutcomes: RunStatusRecordOutcomes
): RunStatusBody {
  return {
    completed_at: terminal.occurred_at,
    connector_id: readConnectorId(started) ?? readConnectorId(terminal),
    // The spine does not carry the connection (connector-instance) id;
    // it is only known while the controller's flight state owns the run.
    connector_instance_id: null,
    failure: buildFailureSummary(terminal),
    known_gaps: terminal.data?.known_gaps,
    known_gaps_summary: terminal.data?.known_gaps_summary,
    links: timelineLink(runId),
    object: "run_status",
    record_outcomes: recordOutcomes,
    run_id: runId,
    started_at: started?.occurred_at ?? null,
    status: terminal.status,
    terminal_reason: readString(terminal.data, "reason") ?? readString(terminal.data, "failure_reason"),
    trace_id: started?.trace_id ?? terminal.trace_id,
  };
}

export function buildActiveRunStatusBody(
  active: RunStatusActiveRun,
  recordOutcomes: RunStatusRecordOutcomes
): RunStatusBody {
  return {
    completed_at: null,
    connector_id: active.connector_id,
    connector_instance_id: active.connector_instance_id,
    failure: null,
    links: timelineLink(active.run_id),
    object: "run_status",
    record_outcomes: recordOutcomes,
    run_id: active.run_id,
    started_at: active.started_at,
    status: "active",
    terminal_reason: null,
    trace_id: active.trace_id,
  };
}

function buildStartedOnlyRunStatusBody(
  runId: string,
  started: RunStatusLifecycleEvent,
  recordOutcomes: RunStatusRecordOutcomes
): RunStatusBody {
  // `run.started` exists but no terminal event and no in-process owner —
  // the honest projection is "no terminal recorded yet"; boot reconciliation
  // will convert orphans to a terminal `run.failed` on the next start.
  return {
    completed_at: null,
    connector_id: readConnectorId(started),
    connector_instance_id: null,
    failure: null,
    links: timelineLink(runId),
    object: "run_status",
    record_outcomes: recordOutcomes,
    run_id: runId,
    started_at: started.occurred_at,
    status: "active",
    terminal_reason: null,
    trace_id: started.trace_id,
  };
}

function buildUnknownRunStatusBody(
  runId: string,
  started: RunStatusLifecycleEvent | null,
  active: RunStatusActiveRun | null,
  recordOutcomes: RunStatusRecordOutcomes
): RunStatusBody {
  return {
    completed_at: null,
    // Only from what is confirmed for this run: its attributed start, or the controller's own
    // record of it. Never from the terminal event the route declined to borrow.
    connector_id: readConnectorId(started) ?? active?.connector_id ?? null,
    connector_instance_id: null,
    failure: null,
    links: timelineLink(runId),
    object: "run_status",
    record_outcomes: recordOutcomes,
    run_id: runId,
    started_at: started?.occurred_at ?? null,
    status: "unknown",
    terminal_reason: null,
    trace_id: started?.trace_id ?? null,
  };
}

function buildBrowserSurfaceRunStatusBody(runId: string, event: RunStatusLifecycleEvent): RunStatusBody | null {
  if (!event.event_type.startsWith("run.browser_surface_")) {
    return null;
  }
  const fallbackStatus =
    typeof event.status === "string" && event.status ? (event.status as BrowserSurfaceRunStatus) : null;
  const surfaceStatus = readBrowserSurfaceStatus(event) ?? fallbackStatus;
  if (!surfaceStatus) {
    return null;
  }
  const terminal =
    surfaceStatus === "cancelled" ||
    surfaceStatus === "deferred" ||
    surfaceStatus === "expired" ||
    surfaceStatus === "released" ||
    surfaceStatus === "surface_failed";
  const reason = readBrowserSurfaceReason(event);
  return {
    completed_at: terminal ? event.occurred_at : null,
    connector_id: readConnectorId(event),
    connector_instance_id: readBrowserSurfaceConnectionId(event),
    failure:
      surfaceStatus === "surface_failed"
        ? {
            connector_error_message: null,
            message: null,
            origin: "browser_surface",
            reason,
          }
        : null,
    links: timelineLink(runId),
    object: "run_status",
    record_outcomes: NO_RECORD_OUTCOMES,
    run_id: runId,
    started_at: null,
    status: surfaceStatus,
    terminal_reason: terminal ? reason : null,
    trace_id: event.trace_id,
  };
}

function findPersonalActiveRun(ctx: RunStatusSources, runId: string, scope: PersonScope): RunStatusActiveRun | null {
  if (ctx.getActiveRunOwner(runId) !== scope.personId) {
    return null;
  }
  return ctx.controller?.findActiveRunByRunId(runId) ?? null;
}

function runNotFound(runId: string): RunStatusAnswer {
  return { code: "not_found", message: `Run not found: ${runId}`, ok: false, status: 404 };
}

/**
 * The one answer to "how did this sync go?". The signed-in page and a person's own agent both get
 * it from here; the routes differ only in how they learn who asks.
 */
export async function answerRunStatus(
  ctx: RunStatusSources,
  { runId, scope }: { readonly runId: string; readonly scope: PersonScope }
): Promise<RunStatusAnswer> {
  if (!(await ctx.canAccessRun(runId, scope))) {
    return runNotFound(runId);
  }

  // A run is its id plus its owning connection. Pick that pair once, from the run's
  // own lifecycle records and the controller's flight state, before any lifecycle or
  // outcome read, so every part of the answer is about the same run. More than one
  // connection under the bare id is ambiguous and is reported, never guessed.
  // Flight state counts only for the person who owns the active run.
  const active = findPersonalActiveRun(ctx, runId, scope);
  const connections = new Set(await ctx.listRunConnectionIds(runId, scope));
  if (active?.connector_instance_id) {
    connections.add(active.connector_instance_id);
  }
  if (connections.size > 1) {
    return {
      code: "run_ambiguous",
      message: `Run id ${runId} belongs to more than one connection; it cannot be resolved by id alone`,
      ok: false,
      status: 409,
    };
  }
  // With no connection on record (older runs), lifecycle reads are by id (still for this
  // person) and the batch outcomes are unknown rather than a guess.
  const connectionId = [...connections][0] ?? null;

  // Durable truth first: once a terminal event exists it wins over any
  // not-yet-finalized in-memory flight state.
  const terminal = await ctx.getRunTerminalEvent(runId, scope, connectionId);
  if (terminal) {
    const browserSurfaceStatus = buildBrowserSurfaceRunStatusBody(runId, terminal);
    if (browserSurfaceStatus) {
      return { body: browserSurfaceStatus, connectionId, ok: true };
    }
    const started = await ctx.getRunStartedEvent(runId, scope, connectionId);
    const recordOutcomes = await loadRecordOutcomes(ctx, runId, scope, connectionId, terminal);
    return { body: buildTerminalRunStatusBody(runId, terminal, started, recordOutcomes), connectionId, ok: true };
  }

  // A terminal event exists for this run id that the pair cannot claim: it names no
  // connection and has no unique trace link to this connection's start (older runs).
  // The run is neither finished nor known to be running, so say that. Never borrow it.
  if (connectionId) {
    if (await ctx.getRunTerminalEvent(runId, scope, null)) {
      const started = await ctx.getRunStartedEvent(runId, scope, connectionId);
      const recordOutcomes = await loadRecordOutcomes(ctx, runId, scope, connectionId, null);
      return { body: buildUnknownRunStatusBody(runId, started, active, recordOutcomes), connectionId, ok: true };
    }
  }

  if (active) {
    const recordOutcomes = await loadRecordOutcomes(ctx, runId, scope, connectionId, null);
    return { body: await withPersonWait(ctx, scope, buildActiveRunStatusBody(active, recordOutcomes)), connectionId, ok: true };
  }

  const started = await ctx.getRunStartedEvent(runId, scope, connectionId);
  if (started) {
    const recordOutcomes = await loadRecordOutcomes(ctx, runId, scope, connectionId, null);
    return { body: await withPersonWait(ctx, scope, buildStartedOnlyRunStatusBody(runId, started, recordOutcomes)), connectionId, ok: true };
  }

  const latest = (await ctx.getLatestRunEvent?.(runId, connectionId, scope)) ?? null;
  const browserSurfaceStatus = latest ? buildBrowserSurfaceRunStatusBody(runId, latest) : null;
  return browserSurfaceStatus ? { body: browserSurfaceStatus, connectionId, ok: true } : runNotFound(runId);
}

async function withPersonWait(ctx: RunStatusSources, scope: PersonScope, body: RunStatusBody): Promise<RunStatusBody> {
  const wait = (await ctx.getPersonWait?.(body.run_id, scope)) ?? null;
  return wait ? { ...body, waiting_for_person: wait } : body;
}

export function mountRefRunStatus(app: AppLike, ctx: MountRefRunStatusContext): void {
  app.get("/_ref/runs/:runId", ctx.requireOwnerSession, ctx.requireReadAuthority, async (req: RouteRequest, res: RouteResponse) => {
    try {
      const runId = decodeURIComponent(req.params.runId as string);
      const answer = await answerRunStatus(ctx, { runId, scope: ctx.ownerPersonScope(req) });
      return answer.ok ? res.json(answer.body) : ctx.pdppError(res, answer.status, answer.code, answer.message, "run_id");
    } catch (err) {
      return ctx.handleError(res, err);
    }
  });
}
