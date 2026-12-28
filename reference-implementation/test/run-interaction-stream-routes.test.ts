// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
/**
 * Integration tests for the run-interaction streaming companion routes.
 *
 * The harness boots the AS app with a deterministic mock companion factory
 * and a connector that emits a `manual_action` interaction. The tests prove:
 *   - mint requires a pending interaction of a streaming-eligible kind
 *   - mint succeeds and returns a token bound to the (run, interaction)
 *   - the SSE viewer channel only attaches with a valid token
 *   - input POSTs are dispatched to the companion after attach
 *   - resolving the interaction tears the streaming session down
 *   - the streaming session never authorizes record reads or unrelated runs
 */
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  type BrowserSurfaceHealth,
  BrowserSurfaceLeaseManager,
  type BrowserSurfaceMode,
  DEFAULT_NEKO_PRIORITY_RANKS,
  // biome-ignore lint/correctness/noUnresolvedImports: Biome resolver lacks this runtime-supported dependency export shape.
} from "@opendatalabs/remote-surface/leases";
import {
  __resetControllerInteractionStateForTests,
  type Controller,
  type PendingInteractionProjection,
  type RunNowResult,
} from "../runtime/controller.ts";
import { canonicalConnectorKey } from "../server/connector-key.ts";
import {
  isManagedNekoSurfaceApproved as isManagedNekoSurfaceApprovedUntyped,
  startServer as startServerUntyped,
} from "../server/index.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import { getOwnerSessionStore } from "../server/stores/owner-session-store.ts";
import {
  createSqliteConnectorInstanceStore,
  makeDefaultAccountConnectorInstanceId,
} from "../server/stores/connector-instance-store.ts";
import { createMockCompanion, type MockCompanion } from "../server/streaming/cdp-companion.ts";
import { createNekoCompanion as createNekoCompanionUntyped } from "../server/streaming/neko-adapter.ts";
import { normalizeReferenceWireViewportPayload } from "../server/streaming/protocol-wire.ts";
import { createStreamingSessionStore } from "../server/streaming/sessions.ts";
import { resolveCredentialFreeFixtureRunEnv } from "./helpers/credential-free-run-fixture.ts";

// Test scaffolding only. The shipped seed declares `credentials` alone, while these
// tests drive connectors that also emit otp and manual_action. Declaring them here
// keeps the shipped seed unchanged and the undeclared-kind refusal intact elsewhere.
function withTestHumanInteraction<T extends Record<string, unknown>>(manifest: T): T {
  return {
    ...manifest,
    capabilities: {
      ...((manifest.capabilities as Record<string, unknown> | undefined) ?? {}),
      human_interaction: ["credentials", "otp", "manual_action"],
    },
  } as T;
}


const REGEXP_1 = /retry/i;
const REGEXP_2 = /retry/i;
const REGEXP_3 = /text\/event-stream/;
const REGEXP_4 = /text\/event-stream/;
const REGEXP_5 = /pdpp_neko_stream=/;
const REGEXP_6 = /Path=\/neko/;
const REGEXP_7 = /^\/neko\?pdpp_stream=/;
const REGEXP_8 = /pdpp_neko_stream=/;
const REGEXP_9 = /Path=\/neko/;
const REGEXP_10 = /<base href="\/neko\/">/;
const REGEXP_11 = /data-pdpp-neko-embed/;
const REGEXP_12 = /header-container/;
const REGEXP_13 = /video-menu/;
const REGEXP_14 = /pdpp-neko-focus/;
const REGEXP_15 = /<body>ok<\/body>/;
const REGEXP_16 = /<base href="\/neko\/">/;
const REGEXP_17 = /data-pdpp-neko-embed/;
const REGEXP_18 = /<body>ok<\/body>/;
const REGEXP_19 = /not configured/;
const REGEXP_20 = /^Bearer\s+realm="pdpp-stream"$/;
const REGEXP_21 = /ws:\/\/|wss:\/\//i;
const REGEXP_22 = /https?:\/\/(?:127\.0\.0\.1|localhost|neko)(?::\d+)?/i;
const REGEXP_23 = /\/json\/version|\/devtools\/browser/i;
const REGEXP_24 = /base_url|cdp_http_url|cdpWsUrl|cdpHttpUrl|webSocketDebuggerUrl/i;
const REGEXP_25 = /docker\.sock|allocatorCredentials/i;

/**
 * `server/index.js` (startServer, isManagedNekoSurfaceApproved) and
 * `server/streaming/neko-adapter.js` (createNekoCompanion) are untyped JS
 * (allowJs, checkJs:false) under server/**, forbidden to touch. Same
 * boundary-cast pattern established in slices 4a/4b/5b/6a: model the real
 * call/return shapes locally from the source and cast the untyped imports
 * once, rather than fighting incomplete structural inference at dozens of
 * call sites.
 */
interface ClosableServer {
  asPort: number;
  asServer: { close: (cb: () => void) => void; closeAllConnections?: () => void };
  controller: Controller;
  rsPort: number;
  rsServer: { close: (cb: () => void) => void; closeAllConnections?: () => void };
  schedulerManager?: { stop?: () => void };
}

interface NekoCompanion {
  ackFrame: (sessionId?: number) => Promise<void>;
  backend: string;
  browser_session_id: string;
  browserOwnerMode?: () => string;
  dispatch: (event: Record<string, unknown>) => Promise<void>;
  getNekoProxyTarget?: () => unknown;
  onEvent: (handler: (event: unknown) => void) => () => void;
  onFrame: (handler: (frame: unknown) => void) => () => void;
  queryNekoStatus?: () => Promise<unknown>;
  start: (viewport?: Record<string, unknown>) => Promise<void>;
  stealthMode?: () => string;
  stop: () => Promise<void>;
}

type NekoCompanionOptions = Record<string, unknown>;

interface StartServerOptions {
  asPort?: number;
  browserSurfaceLeaseManager?: unknown;
  browserSurfaceReadinessProbe?: unknown;
  connectionScopedRunEnvResolver?: typeof resolveCredentialFreeFixtureRunEnv;
  connectorPathResolver?: () => string;
  dbPath?: string;
  isNekoProxyTargetApproved?: unknown;
  interactionTimeoutTimers?: {
    clearTimeout: (timer: unknown) => void;
    setTimeout: (callback: () => void, delayMs: number) => unknown;
  };
  onInteractionPending?: (pending: PendingInteractionProjection) => void;
  onAssistanceRequestRecordedForTest?: (input: { runId: string; assistanceRequestId: string }) => void;
  makeStreamingBrowserSessionId?: (() => string) | undefined;
  nekoProxyAutoLogin?: unknown;
  nekoWindowSettleProbe?: (endpoint: string) => Promise<unknown>;
  ownerAuthPassword?: string;
  presentationScreenStateStore?: unknown;
  quiet?: boolean;
  rsPort?: number;
  streamingClearTimeout?: ((timer: unknown) => void) | undefined;
  streamingCompanionFactory?:
    | ((args: { browser_session_id: string; run_id: string; interaction_id: string; target?: unknown }) => unknown)
    | null;
  streamingLogger?: unknown;
  streamingNow?: (() => number) | undefined;
  onStreamingViewportQueued?: (input: { interactionId: string; runId: string }) => void;
  streamingSessionStore?: unknown;
  streamingSetTimeout?: ((callback: () => void, delay: number) => unknown) | undefined;
}

const startServer = startServerUntyped as unknown as (opts: StartServerOptions) => Promise<ClosableServer>;
const isManagedNekoSurfaceApproved = isManagedNekoSurfaceApprovedUntyped as unknown as (
  target: Record<string, unknown>,
  context: { runId?: string; interactionId?: string; browserSurfaceLeaseManager?: unknown }
) => boolean;
const createNekoCompanion = createNekoCompanionUntyped as unknown as (opts: NekoCompanionOptions) => NekoCompanion;

const __dirname = dirname(fileURLToPath(import.meta.url));
const REFERENCE_IMPL_DIR = join(__dirname, "..");

test("viewport wire normalizes before validating so fractional dimensions never become zero downstream", () => {
  assert.equal(normalizeReferenceWireViewportPayload({ height: 800, width: 0.5 }), null);
  assert.equal(normalizeReferenceWireViewportPayload({ height: 0.5, width: 800 }), null);
  assert.deepEqual(normalizeReferenceWireViewportPayload({ height: 844.9, width: 390.9 }), { height: 844, width: 390 });
});

interface MakeLeaseManagerOptions {
  connectorId?: string;
  hostCdp?: boolean;
  initialActiveLease?: boolean;
  profileKey?: string;
  runId?: string;
  surfaceHealth?: BrowserSurfaceHealth;
  surfaceMode?: BrowserSurfaceMode;
  surfaceSubjectId?: string;
  withSettleEndpoint?: boolean;
}

function makeLeaseManager({
  connectorId = "chatgpt",
  hostCdp = false,
  profileKey = "profile_dynamic_1",
  runId = "run_dynamic_1",
  surfaceHealth = "ready",
  surfaceMode = "dynamic",
  surfaceSubjectId,
  initialActiveLease = false,
  withSettleEndpoint = true,
}: MakeLeaseManagerOptions = {}) {
  return new BrowserSurfaceLeaseManager({
    config: {
      defaultPriorityClass: "background",
      idleTtlMs: 300_000,
      leaseWaitTimeoutMs: 60_000,
      managedConnectors: new Set([connectorId]),
      priorityRanks: DEFAULT_NEKO_PRIORITY_RANKS,
      surfaceCap: 1,
      surfaceMode,
      ...(surfaceMode === "static"
        ? {
            staticCdpHttpUrl: "http://neko:9222",
            staticProfileKey: profileKey,
            staticStreamBaseUrl: "http://10.88.0.4:6080/_ref/browser-surfaces/surface_dynamic_1",
          }
        : {}),
    },
    initialSurfaces: [
      {
        backend: "neko",
        cdp_url: hostCdp ? "http://127.0.0.1:9222" : "http://neko:9222",
        connector_id: connectorId,
        profile_key: profileKey,
        stream_base_url: hostCdp ? "" : "http://10.88.0.4:6080/_ref/browser-surfaces/surface_dynamic_1",
        surface_id: "surface_dynamic_1",
        ...(surfaceSubjectId ? { surface_subject_id: surfaceSubjectId } : {}),
        ...(withSettleEndpoint ? { window_settle_endpoint: "http://neko:9222/pdpp/window-settle" } : {}),
        allocator_metadata: {
          resource_owner: "pdpp-reference",
        },
        health: surfaceHealth,
        ...(initialActiveLease ? { active_lease_id: "lease_dynamic_1" } : {}),
        created_at: "2026-05-12T11:00:00.000Z",
        last_used_at: "2026-05-12T11:00:00.000Z",
      },
    ],
    makeLeaseId: () => "lease_dynamic_1",
    makeSurfaceId: () => "surface_dynamic_1",
    nextFencingToken: () => 1,
    now: () => new Date("2026-05-12T12:00:00.000Z"),
    ...(initialActiveLease
      ? {
          initialLeases: [
            {
              connector_id: connectorId,
              expires_at: "2026-05-12T13:00:00.000Z",
              fencing_token: 1,
              lease_id: "lease_dynamic_1",
              leased_at: "2026-05-12T11:00:01.000Z",
              priority_class: "background",
              profile_key: profileKey,
              requested_at: "2026-05-12T11:00:00.000Z",
              run_id: runId,
              status: "leased",
              surface_id: "surface_dynamic_1",
            },
          ],
        }
      : {}),
  });
}

interface TimelineEvent {
  data?: Record<string, unknown>;
  event_type: string;
  interaction_id?: string;
  [key: string]: unknown;
}

interface TimelineBody {
  data: TimelineEvent[];
}

interface FetchJsonResult {
  body: unknown;
  headers: Headers;
  status: number;
}

async function closeServer(server: ClosableServer): Promise<void> {
  server.schedulerManager?.stop?.();
  server.asServer.closeAllConnections?.();
  server.rsServer.closeAllConnections?.();
  await Promise.allSettled([
    new Promise<void>((r) => server.asServer.close(() => r())),
    new Promise<void>((r) => server.rsServer.close(() => r())),
  ]);
}

async function fetchJson(url: string, opts: RequestInit = {}): Promise<FetchJsonResult> {
  const resp = await fetch(url, opts);
  const text = await resp.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { body, headers: resp.headers, status: resp.status };
}

async function ownerSessionCookie(asUrl: string, password: string): Promise<string> {
  const response = await fetch(`${asUrl}/owner/login`, {
    body: JSON.stringify({ password, return_to: "/" }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
    redirect: "manual",
  });
  const cookie = (response.headers.getSetCookie?.() ?? [])
    .find((value) => value.startsWith("pdpp_owner_session="))
    ?.split(";", 1)[0];
  assert.ok(cookie, "owner login should issue a session cookie");
  return cookie;
}

function presentationAttachmentCookie(response: Response): string {
  const raw = response.headers.getSetCookie?.()[0] || response.headers.get("set-cookie");
  assert.ok(raw, "SSE attach must establish a presentation attachment cookie");
  return raw.split(";", 1)[0] ?? "";
}

interface InjectedClock {
  advance: (ms: number) => void;
  now: () => number;
}

function createInjectedClock(start = 0): InjectedClock {
  let current = start;
  return {
    advance(ms: number) {
      current += ms;
    },
    now() {
      return current;
    },
  };
}

interface InjectedTimer {
  at: number;
  callback: () => void | Promise<void>;
  cancelled: boolean;
  unref: () => InjectedTimer;
}

function createInjectedTimers(clock: InjectedClock) {
  const timers = new Set<InjectedTimer>();
  return {
    clearTimeout(timer: unknown) {
      const injectedTimer = timer as InjectedTimer;
      injectedTimer.cancelled = true;
      timers.delete(injectedTimer);
    },
    async runDue(): Promise<void> {
      const due = [...timers].filter((timer) => timer.at <= clock.now());
      for (const timer of due) {
        timers.delete(timer);
        if (!timer.cancelled) {
          // biome-ignore lint/performance/noAwaitInLoops: Sequential test setup and assertion order is intentional.
          await timer.callback();
        }
      }
    },
    setTimeout(callback: () => void | Promise<void>, delay: number): InjectedTimer {
      const timer: InjectedTimer = {
        at: clock.now() + delay,
        callback,
        cancelled: false,
        unref() {
          return this;
        },
      };
      timers.add(timer);
      return timer;
    },
  };
}

function createManualTimeouts() {
  type Timer = { callback: () => void; cancelled: boolean; delayMs: number };
  const scheduled: Timer[] = [];
  let notifyFirstScheduled!: () => void;
  const firstScheduled = new Promise<void>((resolve) => {
    notifyFirstScheduled = resolve;
  });
  return {
    clearTimeout(timer: unknown) {
      (timer as Timer).cancelled = true;
    },
    firstScheduled,
    fireFirst() {
      const timer = scheduled[0];
      if (!timer || timer.cancelled) throw new Error("interaction timeout timer was not scheduled");
      timer.cancelled = true;
      timer.callback();
    },
    setTimeout(callback: () => void, delayMs: number): Timer {
      const timer = { callback, cancelled: false, delayMs };
      scheduled.push(timer);
      notifyFirstScheduled();
      return timer;
    },
  };
}

async function readBeforeDeadline<T>(promise: Promise<T>, deadline: number, message: string): Promise<T> {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) throw new Error(`${message} did not resolve before its deadline`);
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${message} did not resolve before its deadline`)), remainingMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function assertNoRawBackendAuthority(value: unknown): void {
  const serialized = JSON.stringify(value);
  assert.equal(REGEXP_21.test(serialized), false);
  assert.equal(REGEXP_22.test(serialized), false);
  assert.equal(REGEXP_23.test(serialized), false);
  assert.equal(REGEXP_24.test(serialized), false);
  assert.equal(REGEXP_25.test(serialized), false);
}

async function registerConnector(asUrl: string, manifest: unknown): Promise<void> {
  const r = await fetch(`${asUrl}/connectors`, {
    body: JSON.stringify(manifest),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(r.status, 201, "register connector");
}

interface PendingInteractionEvent extends TimelineEvent {
  interaction_id: string;
}

const pendingInteractions = new Map<string, PendingInteractionProjection>();
const pendingInteractionWaiters = new Map<string, Set<(pending: PendingInteractionProjection) => void>>();
const assistanceRequestIds = new Map<string, string>();
const assistanceRequestWaiters = new Map<string, Set<(assistanceRequestId: string) => void>>();
const serversByAsUrl = new Map<string, ClosableServer>();

function observePendingInteraction(pending: PendingInteractionProjection): void {
  pendingInteractions.set(pending.run_id, pending);
  for (const resolve of pendingInteractionWaiters.get(pending.run_id) ?? []) resolve(pending);
  pendingInteractionWaiters.delete(pending.run_id);
}

function observeAssistanceRequest(input: { runId: string; assistanceRequestId: string }): void {
  assistanceRequestIds.set(input.runId, input.assistanceRequestId);
  for (const resolve of assistanceRequestWaiters.get(input.runId) ?? []) resolve(input.assistanceRequestId);
  assistanceRequestWaiters.delete(input.runId);
}

function waitForPendingInteractionSignal(runId: string, timeoutMs = 5_000): Promise<PendingInteractionProjection> {
  const existing = pendingInteractions.get(runId);
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    // A bound diagnoses a missed hook on CI; success waits only for the controller event.
    const waiters = pendingInteractionWaiters.get(runId) ?? new Set();
    const onPending = (pending: PendingInteractionProjection) => finish(undefined, pending);
    const finish = (error?: Error, pending?: PendingInteractionProjection) => {
      clearTimeout(timer);
      waiters.delete(onPending);
      if (waiters.size === 0) pendingInteractionWaiters.delete(runId);
      if (error) reject(error);
      else if (pending) resolve(pending);
    };
    const timer = setTimeout(() => finish(new Error(`no pending-interaction signal for run ${runId} within ${timeoutMs}ms`)), timeoutMs);
    waiters.add(onPending);
    pendingInteractionWaiters.set(runId, waiters);
    const raced = pendingInteractions.get(runId);
    if (raced) finish(undefined, raced);
  });
}

async function waitForPendingInteraction(
  asUrl: string,
  runId: string,
  timeoutMs = 5000,
  cookie?: string
): Promise<PendingInteractionEvent> {
  await waitForPendingInteractionSignal(runId, timeoutMs);
  const { body } = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(runId)}/timeline`, {
    ...(cookie ? { headers: { Cookie: cookie } } : {}),
  });
  const timeline = body as Partial<TimelineBody> | null;
  if (timeline && Array.isArray(timeline.data)) {
    const required = timeline.data.find((event) => event.event_type === "run.interaction_required");
    const completed = timeline.data.find((event) => event.event_type === "run.interaction_completed");
    if (required && !completed) {
      assert.ok(required.interaction_id, "pending interaction carries an interaction_id");
      return required as PendingInteractionEvent;
    }
  }
  throw new Error(`run ${runId} emitted a pending-interaction signal without a pending timeline event`);
}

async function waitForAssistanceRequest(asUrl: string, runId: string, timeoutMs = 5000): Promise<TimelineEvent> {
  const assistanceRequestId = await new Promise<string>((resolve, reject) => {
    const existing = assistanceRequestIds.get(runId);
    if (existing) {
      resolve(existing);
      return;
    }
    const waiters = assistanceRequestWaiters.get(runId) ?? new Set();
    let timer: NodeJS.Timeout; // eslint-disable-line prefer-const -- the listener closes over this handle before it is assigned
    const onAssistanceRequest = (id: string) => {
      clearTimeout(timer);
      waiters.delete(onAssistanceRequest);
      if (waiters.size === 0) assistanceRequestWaiters.delete(runId);
      resolve(id);
    };
    timer = setTimeout(() => {
      waiters.delete(onAssistanceRequest);
      if (waiters.size === 0) assistanceRequestWaiters.delete(runId);
      reject(new Error(`no recorded assistance-request event for run ${runId} within ${timeoutMs}ms`));
    }, timeoutMs);
    waiters.add(onAssistanceRequest);
    assistanceRequestWaiters.set(runId, waiters);
    const raced = assistanceRequestIds.get(runId);
    if (raced) onAssistanceRequest(raced);
  });
  const { body } = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(runId)}/timeline`);
  const timeline = body as Partial<TimelineBody> | null;
  const requested = timeline?.data?.find((event) => {
    if (event.event_type !== "run.assistance_requested") return false;
    const data = event.data as Record<string, unknown> | undefined;
    return event.interaction_id === assistanceRequestId || data?.assistance_request_id === assistanceRequestId;
  });
  if (requested) {
    return requested;
  }
  throw new Error(`run ${runId} recorded assistance request ${assistanceRequestId} without its timeline event`);
}

async function waitForRunTerminal(asUrl: string, runId: string): Promise<TimelineBody> {
  const server = serversByAsUrl.get(asUrl);
  if (!server) throw new Error(`no active harness server for ${asUrl}`);
  await waitForCondition(server.controller.awaitRun(runId).then(() => undefined), `run ${runId} terminal state`, 10_000);
  const { body } = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(runId)}/timeline`);
  const timeline = body as Partial<TimelineBody> | null;
  const terminal = timeline?.data?.find((event) =>
    ["run.completed", "run.failed", "run.cancelled", "run.abandoned"].includes(event.event_type)
  );
  if (terminal && Array.isArray(timeline?.data)) return timeline as TimelineBody;
  throw new Error(`run ${runId} settled without a terminal timeline event`);
}

async function waitForCondition(signal: Promise<void>, message: string, timeoutMs = 5_000): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    signal,
    new Promise<never>((_, reject) => {
      // A bound diagnoses a missing callback; successful tests wait only for the emitted signal.
      timer = setTimeout(() => {
        try {
          assert.fail(message);
        } catch (error) {
          reject(error);
        }
      }, timeoutMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function buildManualActionConnector(
  tmpDir: string,
  {
    kind = "manual_action",
    registerTarget = false,
    timeoutSeconds = 60,
  }: { kind?: string; registerTarget?: boolean; timeoutSeconds?: number } = {}
): string {
  const path = join(tmpDir, "connector.mjs");
  const targetRegistration = registerTarget
    ? `
    const runId = process.env.PDPP_RUN_ID;
    const referenceBaseUrl = process.env.PDPP_REFERENCE_BASE_URL;
    const registrationToken = process.env.PDPP_STREAMING_REGISTRATION_TOKEN;
    const registrationUrl = \`\${referenceBaseUrl}/admin/runs/\${encodeURIComponent(runId)}/interactions/int_stream_1/streaming-target\`;
    const registration = await fetch(registrationUrl, {
      body: JSON.stringify({ backend: 'cdp', ws_url: 'ws://127.0.0.1:9222/devtools/page/direct-cdp-test' }),
      headers: { authorization: \`Bearer \${registrationToken}\`, 'content-type': 'application/json' },
      method: 'PUT',
    });
    if (!registration.ok) throw new Error(\`streaming target registration failed: \${registration.status}\`);
`
    : "";
  const interactionResponse = `process.stdout.write(JSON.stringify({
      type: 'INTERACTION',
      request_id: 'int_stream_1',
      kind: '${kind}',
      message: 'Need browser control to continue.',
      timeout_seconds: ${timeoutSeconds},
    }) + '\\n');`;
  const startHandler = registerTarget
    ? `(async () => {${targetRegistration}
    ${interactionResponse}
    })().catch((error) => { process.stderr.write(String(error)); process.exit(1); });`
    : interactionResponse;
  writeFileSync(
    path,
    `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin, terminal: false });
let started = false;
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'START' && !started) {
    started = true;
    ${startHandler}
    return;
  }
  if (msg.type === 'INTERACTION_RESPONSE') {
    process.stdout.write(JSON.stringify({ type: 'DONE', status: 'succeeded', records_emitted: 0 }) + '\\n');
    rl.close();
    process.exit(0);
  }
});
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
`,
    "utf8"
  );
  return path;
}

function buildNoResponseBrowserAssistanceConnector(tmpDir: string): string {
  const path = join(tmpDir, "connector-assistance.mjs");
  writeFileSync(
    path,
    `
import { createInterface } from 'readline';
import { MessageChannel } from 'node:worker_threads';
// Keep this simulated connector alive after it ignores the browser response, without a timer.
const keepAlive = new MessageChannel();
keepAlive.port1.on('message', () => {});
keepAlive.port1.ref();
keepAlive.port2.ref();
const rl = createInterface({ input: process.stdin, terminal: false });
let started = false;
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'START' && !started) {
    started = true;
    process.stdout.write(JSON.stringify({
      type: 'ASSISTANCE',
      assistance_request_id: 'asst_stream_1',
      progress_posture: 'blocked',
      owner_action: 'operate_attachment',
      response_contract: 'none',
      sensitivity: 'non_secret',
      message: 'Finish login in the browser surface.',
      attachments: [{ kind: 'browser_surface', role: 'streaming_companion' }],
      timeout_seconds: 60,
    }) + '\\n');
  }
});
process.on('SIGTERM', () => { keepAlive.port1.close(); keepAlive.port2.close(); process.exit(0); });
process.on('SIGINT', () => { keepAlive.port1.close(); keepAlive.port2.close(); process.exit(0); });
`,
    "utf8"
  );
  return path;
}

interface MockNekoCompanionOptions {
  browserOwnerMode?: string;
  dispatchedEvents?: unknown[];
  startedViewports?: unknown[];
  status?: unknown;
  stealthMode?: string;
}

function makeMockNekoCompanion(upstreamOrigin: string, options: MockNekoCompanionOptions = {}) {
  return ({ browser_session_id }: { browser_session_id: string }): NekoCompanion => {
    const companion: NekoCompanion = {
      async ackFrame() {
        /* intentionally empty */
      },
      backend: "neko",
      browser_session_id,
      browserOwnerMode() {
        return options.browserOwnerMode || "neko-owned";
      },
      // biome-ignore lint/suspicious/useAwait: Async callback preserves the dependency contract and rejection timing.
      async dispatch(event) {
        options.dispatchedEvents?.push(event);
      },
      getNekoProxyTarget() {
        return { origin: upstreamOrigin };
      },
      onEvent() {
        return () => {
          /* intentionally empty */
        };
      },
      onFrame() {
        return () => {
          /* intentionally empty */
        };
      },
      // biome-ignore lint/suspicious/useAwait: Async callback preserves the dependency contract and rejection timing.
      async start(viewport) {
        options.startedViewports?.push(viewport);
      },
      stealthMode() {
        return options.stealthMode || "balanced";
      },
      async stop() {
        /* intentionally empty */
      },
    };
    if ("status" in options) {
      companion.queryNekoStatus = async () => options.status;
    }
    return companion;
  };
}

function makeAbortableNekoSleep(): (ms: number, signal?: AbortSignal) => Promise<void> {
  return (_ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      signal?.addEventListener("abort", () => resolve(), { once: true });
    });
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    headers: { "content-type": "application/json" },
    status: 200,
  });
}

function makePhonePresentationCompanion({
  screenSelections,
  windowAcknowledgements,
}: {
  screenSelections: unknown[];
  windowAcknowledgements: unknown[];
}) {
  const baseline = { height: 900, rate: 30, width: 1440 };
  // A phone portrait gets the screen of its own CSS shape scaled up to the 504 px minimum window width (xorg.conf has 504x1104).
  const configurations = [{ height: 1104, rate: 30, width: 504 }, { height: 412, rate: 30, width: 915 }, baseline];
  return ({ browser_session_id }: { browser_session_id: string }): NekoCompanion => {
    // biome-ignore lint/suspicious/useAwait: Async callback preserves the dependency contract and rejection timing.
    const fetchImpl = async (url: string, init: { method?: string; body?: string } = {}): Promise<Response> => {
      const method = init.method || "GET";
      if (url === "https://neko.test/api/room/screen" && method === "GET") {
        return jsonResponse(baseline);
      }
      if (url === "https://neko.test/api/room/screen/configurations" && method === "GET") {
        return jsonResponse(configurations);
      }
      if (url === "https://neko.test/api/room/screen" && method === "POST") {
        const selection = JSON.parse(init.body ?? "");
        screenSelections.push(selection);
        return jsonResponse(selection);
      }
      if (url === "https://neko.test/api/room/window" && method === "POST") {
        const acknowledgement = JSON.parse(init.body ?? "");
        windowAcknowledgements.push(acknowledgement);
        return jsonResponse({ acknowledged: true, ...acknowledgement });
      }
      if (url.startsWith("https://neko.test/pdpp/window-settle") && method === "GET") {
        const requested = new URL(url);
        return jsonResponse({
          height: Number(requested.searchParams.get("height")),
          settled: true,
          width: Number(requested.searchParams.get("width")),
        });
      }
      if (url === "https://neko.test/api/room/screen/cast.jpg" && method === "GET") {
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      }
      throw new Error(`unexpected n.eko request: ${method} ${url}`);
    };
    return createNekoCompanion({
      bearerToken: "test-token",
      browser_session_id,
      fetchImpl,
      origin: "https://neko.test",
      pollIntervalMs: 60_000,
      screenConfigurationsEndpoint: "/api/room/screen/configurations",
      screenEndpoint: "/api/room/screen",
      sleep: makeAbortableNekoSleep(),
      windowEndpoint: "/api/room/window",
      windowSettleEndpoint: "/pdpp/window-settle",
    });
  };
}

function makeRestoreGate() {
  let releaseStop: () => void = () => {
    throw new Error("releaseStop not yet assigned");
  };
  let signalStarted: () => void = () => undefined;
  const whenStarted = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  const stopGate = new Promise<void>((resolve) => {
    releaseStop = resolve;
  });
  return {
    release() {
      releaseStop();
    },
    whenStarted,
    async stop() {
      signalStarted();
      await stopGate;
    },
  };
}

function makeGatedNekoCompanion(stop: () => Promise<void>) {
  return ({ browser_session_id }: { browser_session_id: string }): NekoCompanion => ({
    async ackFrame() {
      /* intentionally empty */
    },
    backend: "neko",
    browser_session_id,
    async dispatch() {
      /* intentionally empty */
    },
    getNekoProxyTarget() {
      return { origin: "http://127.0.0.1:9" };
    },
    onEvent() {
      return () => {
        /* intentionally empty */
      };
    },
    onFrame() {
      return () => {
        /* intentionally empty */
      };
    },
    async start() {
      /* intentionally empty */
    },
    stop,
  });
}

interface CompanionSpawnArgs {
  browser_session_id: string;
  interaction_id: string;
  run_id: string;
  target?: unknown;
}

/**
 * The harness's per-test override bag. Genuinely a wide, loosely-typed grab
 * bag by design — each test overrides only the handful of seams it's
 * exercising, and the same object is passed straight through to
 * `buildManualActionConnector`'s `{kind, timeoutSeconds}` destructure AND
 * into `startServer`'s many independent options. `Record<string, unknown>`
 * intersected with the known fields is the honest shape here (same pattern
 * as `NekoCompanionOptions`), not a suppression.
 */
interface HarnessOptions extends Record<string, unknown> {
  browserSurfaceLeaseManager?: unknown;
  browserSurfaceReadinessProbe?: unknown;
  buildConnector?: (tmpDir: string) => string;
  isNekoProxyTargetApproved?: unknown;
  interactionTimeoutTimers?: StartServerOptions["interactionTimeoutTimers"];
  kind?: string;
  makeCompanion?: (args: CompanionSpawnArgs) => unknown;
  makeStreamingBrowserSessionId?: () => string;
  manifestName?: string;
  nekoProxyAutoLogin?: unknown;
  nekoWindowSettleProbe?: (endpoint: string) => Promise<unknown>;
  ownerAuthPassword?: string;
  registerTarget?: boolean;
  streamingClearTimeout?: (timer: unknown) => void;
  streamingCompanionFactory?: StartServerOptions["streamingCompanionFactory"];
  streamingLogger?: unknown;
  streamingNow?: () => number;
  streamingOwnerSessionRecheckMs?: number;
  onStreamingViewportQueued?: (input: { interactionId: string; runId: string }) => void;
  streamingSessionStore?: unknown;
  streamingSetTimeout?: (callback: () => void, delay: number) => unknown;
  timeoutSeconds?: number;
}

interface HarnessCompanionRecord {
  browser_session_id: string;
  companion: MockCompanion;
  interaction_id: string;
  run_id: string;
  target: Record<string, unknown> | null;
}

interface SpotifyManifest {
  connector_id: string;
  [key: string]: unknown;
}

interface HarnessContext {
  asUrl: string;
  companions: HarnessCompanionRecord[];
  server: ClosableServer;
  spotifyManifest: SpotifyManifest;
}

/**
 * `mint` results come from the generic `fetchJson()` helper (`body: unknown`)
 * across ~30 tests and ~80 call sites in this file. Rather than threading a
 * cast through every test body, `mint.body` is cast to this one shape at each
 * access site via the `MintBody` alias below — same boundary-typing tradeoff
 * as the other `Record<string, unknown>`-based local types in this file.
 */
interface MintBody {
  clipboard_path?: string;
  error?: { code?: string; message?: string; [key: string]: unknown };
  input_path?: string;
  interaction_id?: string;
  object?: string;
  run_id?: string;
  token?: string;
  viewer_path?: string;
  viewport?: { width?: number; height?: number; [key: string]: unknown };
  viewport_path?: string;
  [key: string]: unknown;
}

/**
 * `streamingLogger.info(record)` observations captured across the n.eko
 * proxy-diagnostic tests. The logger is genuinely structured-but-untyped
 * (an internal transport-diagnostic shape, not a public contract), so a
 * permissive record with the fields these tests assert against is the
 * honest local type — same tradeoff as `HarnessOptions`/`NekoCompanionOptions`.
 */
/** `MockCompanion.inputs: unknown[]` items dispatched via `dispatch(event)`. */
interface InputEvent {
  action?: string;
  deviceScaleFactor?: number;
  height?: number;
  mobile?: boolean;
  screenHeight?: number;
  screenWidth?: number;
  text?: string;
  type?: string;
  width?: number;
  [key: string]: unknown;
}

interface StreamObservation {
  backend?: string;
  error_code?: string;
  event?: string;
  stage?: string;
  target_protocol?: string;
  transport?: string;
  [key: string]: unknown;
}

async function withHarness(options: HarnessOptions | null, fn: (ctx: HarnessContext) => Promise<void>): Promise<void> {
  __resetControllerInteractionStateForTests();
  const harnessOptions = options || {};
  const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-ref-stream-"));
  const connectorPath =
    typeof harnessOptions.buildConnector === "function"
      ? harnessOptions.buildConnector(tmpDir)
      : buildManualActionConnector(tmpDir, harnessOptions);
  const companions: HarnessCompanionRecord[] = [];
  const observedPendingRunIds = new Set<string>();
  const observedAssistanceRunIds = new Set<string>();
  const streamingCompanionFactory = ({
    browser_session_id,
    run_id,
    interaction_id,
    target = null,
  }: CompanionSpawnArgs) => {
    const companion =
      typeof harnessOptions.makeCompanion === "function"
        ? harnessOptions.makeCompanion({ browser_session_id, interaction_id, run_id, target })
        : createMockCompanion({ browser_session_id });
    companions.push({
      browser_session_id,
      companion: companion as MockCompanion,
      interaction_id,
      run_id,
      target: target as Record<string, unknown> | null,
    });
    return companion;
  };
  const server = await startServer({
    asPort: 0,
    browserSurfaceLeaseManager: harnessOptions.browserSurfaceLeaseManager,
    browserSurfaceReadinessProbe: harnessOptions.browserSurfaceReadinessProbe,
    connectionScopedRunEnvResolver: resolveCredentialFreeFixtureRunEnv,
    connectorPathResolver: () => connectorPath,
    dbPath: ":memory:",
    isNekoProxyTargetApproved: harnessOptions.isNekoProxyTargetApproved,
    ...(harnessOptions.interactionTimeoutTimers
      ? { interactionTimeoutTimers: harnessOptions.interactionTimeoutTimers }
      : {}),
    makeStreamingBrowserSessionId: harnessOptions.makeStreamingBrowserSessionId,
    nekoProxyAutoLogin: harnessOptions.nekoProxyAutoLogin,
    onInteractionPending: (pending: PendingInteractionProjection) => {
      observedPendingRunIds.add(pending.run_id);
      observePendingInteraction(pending);
    },
    onAssistanceRequestRecordedForTest: (input) => {
      observedAssistanceRunIds.add(input.runId);
      observeAssistanceRequest(input);
    },
    ...(harnessOptions.ownerAuthPassword ? { ownerAuthPassword: harnessOptions.ownerAuthPassword } : {}),
    nekoWindowSettleProbe:
      harnessOptions.nekoWindowSettleProbe ??
      (async () => ({ json: async () => ({ height: 900, settled: true, width: 1440 }), ok: true })),
    ...(harnessOptions.onStreamingViewportQueued
      ? { onStreamingViewportQueued: harnessOptions.onStreamingViewportQueued }
      : {}),
    quiet: true,
    rsPort: 0,
    streamingClearTimeout: harnessOptions.streamingClearTimeout,
    streamingCompanionFactory:
      harnessOptions.streamingCompanionFactory === undefined
        ? streamingCompanionFactory
        : (harnessOptions.streamingCompanionFactory as NonNullable<StartServerOptions["streamingCompanionFactory"]>),
    streamingLogger: harnessOptions.streamingLogger,
    streamingNow: harnessOptions.streamingNow,
    ...(harnessOptions.streamingOwnerSessionRecheckMs
      ? { streamingOwnerSessionRecheckMs: harnessOptions.streamingOwnerSessionRecheckMs }
      : {}),
    streamingSessionStore: harnessOptions.streamingSessionStore,
    streamingSetTimeout: harnessOptions.streamingSetTimeout,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  serversByAsUrl.set(asUrl, server);
  const manifestName = harnessOptions.manifestName || "spotify";
  const spotifyManifest: SpotifyManifest = withTestHumanInteraction(JSON.parse(readFileSync(join(REFERENCE_IMPL_DIR, `fixtures/seed-manifests/${manifestName}.json`), "utf8")));
  try {
    await registerConnector(asUrl, spotifyManifest);
    await fn({ asUrl, companions, server, spotifyManifest });
  } finally {
    try {
      const runIds = new Set(companions.map(({ run_id }) => run_id));
      await Promise.all(
        Array.from(runIds, async (runId) => {
          const pending = server.controller.getPendingInteraction(runId);
          if (pending) {
            await server.controller.respondToInteraction(runId, {
              interaction_id: pending.interaction_id,
              status: "cancelled",
            });
          }
        })
      );
      const cancellations = await Promise.all(
        Array.from(runIds, (runId) => server.controller.cancelRun(runId, OWNER_AUTH_DEFAULT_SUBJECT_ID))
      );
      const drain = await server.controller.drainActiveRuns(5000);
      assert.equal(
        drain.timedOut,
        0,
        `streaming harness left ${drain.timedOut} connector run(s) active after ${JSON.stringify(cancellations)}`
      );
    } finally {
      try {
        await closeServer(server);
      } finally {
        serversByAsUrl.delete(asUrl);
        for (const runId of observedPendingRunIds) {
          pendingInteractions.delete(runId);
          pendingInteractionWaiters.delete(runId);
        }
        for (const runId of observedAssistanceRunIds) {
          assistanceRequestIds.delete(runId);
          assistanceRequestWaiters.delete(runId);
        }
        __resetControllerInteractionStateForTests();
        rmSync(tmpDir, { force: true, recursive: true });
      }
    }
  }
}

interface StartedRun {
  run_id: string;
  [key: string]: unknown;
}

interface ExpiredPresentationContext {
  abort: AbortController;
  asUrl: string;
  clock: InjectedClock;
  companions: HarnessCompanionRecord[];
  mint: FetchJsonResult;
  pending: TimelineEvent;
  server: ClosableServer;
  started: StartedRun;
  timers: ReturnType<typeof createInjectedTimers>;
}

async function withExpiredPresentation(
  harnessOptions: HarnessOptions,
  fn: (ctx: ExpiredPresentationContext) => Promise<void>
): Promise<void> {
  const clock = createInjectedClock();
  const timers = createInjectedTimers(clock);
  const streamingSessionStore = createStreamingSessionStore({ now: clock.now, ttlMs: 100 });
  await withHarness(
    {
      ...harnessOptions,
      streamingClearTimeout: timers.clearTimeout,
      streamingNow: clock.now,
      streamingSessionStore,
      streamingSetTimeout: timers.setTimeout,
    },
    async ({ asUrl, spotifyManifest, ...context }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      const pending = await waitForPendingInteraction(asUrl, started.run_id);
      const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
        body: JSON.stringify({ interaction_id: pending.interaction_id }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(mint.status, 201);
      const mintBody = mint.body as { viewer_path: string; [key: string]: unknown };
      const abort = new AbortController();
      const stream = await fetch(`${asUrl}${mintBody.viewer_path}`, { signal: abort.signal });
      assert.equal(stream.status, 200);
      clock.advance(101);
      await fn({ ...context, abort, asUrl, clock, mint, pending, started, timers });
    }
  );
}

async function startRun(asUrl: string, connectorId: string, cookie?: string): Promise<StartedRun> {
  const r = await fetch(`${asUrl}/_ref/connectors/${encodeURIComponent(connectorId)}/run`, {
    ...(cookie ? { headers: { Cookie: cookie } } : {}),
    method: "POST",
  });
  assert.equal(r.status, 202);
  return (await r.json()) as StartedRun;
}

async function cancelRun(asUrl: string, runId: string, interactionId: string, cookie?: string): Promise<void> {
  const response = await fetch(`${asUrl}/_ref/runs/${encodeURIComponent(runId)}/interaction`, {
    body: JSON.stringify({ interaction_id: interactionId, status: "cancelled" }),
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    method: "POST",
  });
  const responseBody = await response.text();
  assert.equal(response.status, 202, `cancel interaction: ${responseBody}`);
  await waitForRunTerminal(asUrl, runId);
}

async function requestNekoUpgrade(asUrl: string, cookie: string): Promise<void> {
  const target = new URL("/neko/socket", asUrl);
  await new Promise<void>((resolve, reject) => {
    const request = http.request({
      headers: {
        Connection: "Upgrade",
        Cookie: cookie,
        Upgrade: "websocket",
      },
      host: target.hostname,
      path: target.pathname,
      port: target.port,
    });
    request.once("response", (response) => {
      assert.equal(response.statusCode, 502);
      response.resume();
      response.once("end", () => resolve());
    });
    request.once("upgrade", () => reject(new Error("unexpected successful n.eko upgrade")));
    request.once("error", reject);
    request.end();
  });
}

test("managed n.eko approval is lease, surface, profile, run, interaction, readiness, and origin scoped", () => {
  const leaseManager = makeLeaseManager();
  const acquired = leaseManager.acquire({
    connectorId: "chatgpt",
    profileKey: "profile_dynamic_1",
    runId: "run_dynamic_1",
  });
  assert.equal(acquired.lease.status, "leased");

  const target: Record<string, unknown> & { interaction_id?: string } = {
    cdp_http_url: "http://neko:9222",
    interaction_id: "int_a",
    lease_id: "lease_dynamic_1",
    origin: "http://10.88.0.4:6080/_ref/browser-surfaces/surface_dynamic_1",
    profile_key: "profile_dynamic_1",
    surface_id: "surface_dynamic_1",
  };
  const context = {
    browserSurfaceLeaseManager: leaseManager,
    interactionId: "int_a",
    runId: "run_dynamic_1",
  };

  assert.equal(isManagedNekoSurfaceApproved(target, context), true);
  const { interaction_id: _interactionId, ...targetWithoutInteraction } = target;
  assert.equal(isManagedNekoSurfaceApproved(targetWithoutInteraction, context), false);
  assert.equal(isManagedNekoSurfaceApproved({ ...target, interaction_id: "int_b" }, context), false);
  assert.equal(isManagedNekoSurfaceApproved({ ...target, surface_id: "surface_other" }, context), false);
  assert.equal(isManagedNekoSurfaceApproved({ ...target, lease_id: "lease_other" }, context), false);
  assert.equal(isManagedNekoSurfaceApproved({ ...target, profile_key: "profile_other" }, context), false);
  assert.equal(isManagedNekoSurfaceApproved({ ...target, cdp_http_url: "http://neko:9333" }, context), false);
  assert.equal(isManagedNekoSurfaceApproved({ ...target, origin: "http://10.88.0.4:6080/neko" }, context), false);
  assert.equal(isManagedNekoSurfaceApproved(target, { ...context, runId: "run_other" }), false);

  leaseManager.release({ fencingToken: acquired.lease.fencing_token, leaseId: acquired.lease.lease_id });
  assert.equal(isManagedNekoSurfaceApproved(target, context), false);
});

test("managed n.eko approval rejects a non-ready real lease-manager surface", () => {
  const leaseManager = makeLeaseManager({ initialActiveLease: true, surfaceHealth: "starting" });

  assert.equal(
    isManagedNekoSurfaceApproved(
      {
        interaction_id: "int_a",
        lease_id: "lease_dynamic_1",
        origin: "http://10.88.0.4:6080/_ref/browser-surfaces/surface_dynamic_1",
        profile_key: "profile_dynamic_1",
        surface_id: "surface_dynamic_1",
      },
      {
        browserSurfaceLeaseManager: leaseManager,
        interactionId: "int_a",
        runId: "run_dynamic_1",
      }
    ),
    false
  );
});

test("mint accepts a pending manual_action interaction", async () => {
  await withHarness({}, async ({ asUrl, spotifyManifest }) => {
    const started = await startRun(asUrl, spotifyManifest.connector_id);
    const pending = await waitForPendingInteraction(asUrl, started.run_id);
    const beforeMint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/timeline`);
    const beforeMintBody = beforeMint.body as TimelineBody;
    const assistanceRequested = beforeMintBody.data.find((event) => event.event_type === "run.assistance_requested");
    assert.ok(assistanceRequested, "manual_action should project to run.assistance_requested");
    assert.equal(assistanceRequested.interaction_id, pending.interaction_id);
    assert.equal(assistanceRequested.data?.assistance_request_id, pending.interaction_id);
    assert.equal(assistanceRequested.data?.progress_posture, "blocked");
    assert.equal(assistanceRequested.data?.owner_action, "operate_attachment");
    assert.equal(assistanceRequested.data?.response_contract, "response_required");
    assert.equal(assistanceRequested.data?.sensitivity, "non_secret");
    assert.deepEqual(assistanceRequested.data?.attachments, [{ kind: "browser_surface", role: "streaming_companion" }]);

    const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
      body: JSON.stringify({
        interaction_id: pending.interaction_id,
        viewport: { height: 600, width: 800 },
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(mint.status, 201);
    const mintBody = mint.body as MintBody;
    assert.equal(mintBody.object, "run_interaction_stream_session");
    assert.equal(typeof mintBody.token, "string");
    assert.ok((mintBody.token ?? "").length >= 32);
    assert.ok((mintBody.viewer_path ?? "").startsWith("/_ref/run-interaction-streams/"));

    await cancelRun(asUrl, started.run_id, pending.interaction_id);
    const afterCancel = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/timeline`);
    const afterCancelBody = afterCancel.body as TimelineBody;
    const assistanceCancelled = afterCancelBody.data.find((event) => event.event_type === "run.assistance_cancelled");
    assert.ok(assistanceCancelled, "manual_action cancellation should project to run.assistance_cancelled");
    assert.equal(assistanceCancelled.interaction_id, pending.interaction_id);
    assert.equal(assistanceCancelled.data?.status, "cancelled");
  });
});

test("mint streams a host lease through its CDP endpoint", async () => {
  const connectorId = "https://registry.pdpp.dev/connectors/spotify";
  const leaseManager = makeLeaseManager({ connectorId, hostCdp: true });
  let seenTarget: Record<string, unknown> | null = null;

  await withHarness(
    {
      browserSurfaceLeaseManager: leaseManager,
      streamingCompanionFactory: ({ browser_session_id, target }) => {
        seenTarget = target as Record<string, unknown> | null;
        return createMockCompanion({ browser_session_id });
      },
    },
    async ({ asUrl, spotifyManifest }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      leaseManager.acquire({
        connectorId,
        profileKey: "profile_dynamic_1",
        runId: started.run_id,
      });
      const pending = await waitForPendingInteraction(asUrl, started.run_id);
      try {
        const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
          body: JSON.stringify({ interaction_id: pending.interaction_id, viewport: { height: 600, width: 800 } }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        });

        assert.equal(mint.status, 201, JSON.stringify(mint.body));
        assert.equal((mint.body as MintBody).object, "run_interaction_stream_session");
        assert.equal(seenTarget?.backend, "cdp");
        assert.equal(seenTarget?.cdp_http_url, "http://127.0.0.1:9222");
      } finally {
        await cancelRun(asUrl, started.run_id, pending.interaction_id);
      }
    }
  );
});

test("attached host stream loses attach and input authority when its lease is released", async () => {
  const connectorId = "https://registry.pdpp.dev/connectors/spotify";
  const leaseManager = makeLeaseManager({ connectorId, hostCdp: true });
  await withHarness(
    { browserSurfaceLeaseManager: leaseManager },
    async ({ asUrl, spotifyManifest, companions }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      const acquired = leaseManager.acquire({ connectorId, profileKey: "profile_dynamic_1", runId: started.run_id });
      const pending = await waitForPendingInteraction(asUrl, started.run_id);
      const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
        body: JSON.stringify({ interaction_id: pending.interaction_id }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(mint.status, 201);
      const body = mint.body as MintBody;
      const abort = new AbortController();
      const stream = await fetch(`${asUrl}${body.viewer_path}`, { signal: abort.signal });
      assert.equal(stream.status, 200);
      const attachmentCookie = presentationAttachmentCookie(stream);
      assert.ok(stream.body);
      const reader = stream.body.getReader();
      await readBeforeDeadline(reader.read(), Date.now() + 5_000, "initial interaction stream attachment");
      const companion = companions.find((entry) => entry.run_id === started.run_id)?.companion;
      assert.ok(companion);

      leaseManager.release({
        fencingToken: acquired.lease.fencing_token,
        leaseId: acquired.lease.lease_id,
      });
      const input = await fetchJson(`${asUrl}${body.input_path}`, {
        body: JSON.stringify({ action: "click", type: "mouse", x: 1, y: 1 }),
        headers: { "Content-Type": "application/json", Cookie: attachmentCookie },
        method: "POST",
      });
      assert.equal(input.status, 410);
      assert.equal((input.body as MintBody).error?.code, "browser_surface_lease_lost");
      assert.equal(companion.inputs.length, 0);
      assert.equal(companion.started(), false);

      abort.abort();
      await reader.cancel().catch(() => undefined);
      await cancelRun(asUrl, started.run_id, pending.interaction_id);
    }
  );
});

test("attached host stream stops frame delivery as soon as its lease is lost, before the next keepalive poll", async () => {
  // routes.ts polls hostLeaseIsCurrent() every 15s on an open SSE connection
  // and revalidates on the next attach/input request, but a frame pushed
  // between a lease release and that poll must not reach the viewer. The
  // companion's onFrame callback must check the lease itself.
  const connectorId = "https://registry.pdpp.dev/connectors/spotify";
  const leaseManager = makeLeaseManager({ connectorId, hostCdp: true });
  await withHarness(
    { browserSurfaceLeaseManager: leaseManager },
    async ({ asUrl, spotifyManifest, companions }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      const acquired = leaseManager.acquire({ connectorId, profileKey: "profile_dynamic_1", runId: started.run_id });
      const pending = await waitForPendingInteraction(asUrl, started.run_id);
      const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
        body: JSON.stringify({ interaction_id: pending.interaction_id }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(mint.status, 201);
      const body = mint.body as MintBody;

      const abort = new AbortController();
      const sseResp = await fetch(`${asUrl}${body.viewer_path}`, { signal: abort.signal });
      assert.equal(sseResp.status, 200);
      assert.ok(sseResp.body);
      const reader = sseResp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      async function readRawBytes(deadline: number): Promise<void> {
        const { value, done } = await readBeforeDeadline(reader.read(), deadline, "lease-loss stream event");
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
      }
      await readRawBytes(Date.now() + 1000); // prime "attached"
      assert.ok(buffer.includes("event: attached"));
      buffer = "";

      const companion = companions.find((entry) => entry.run_id === started.run_id)?.companion;
      assert.ok(companion);

      leaseManager.release({
        fencingToken: acquired.lease.fencing_token,
        leaseId: acquired.lease.lease_id,
      });
      // Push a frame immediately after release, well before the 15s keepalive poll.
      companion.pushFrame({ data: "AFTER_RELEASE", sessionId: 1 });

      const frameDeadline = Date.now() + 2000;
      let sawError = false;
      while (Date.now() < frameDeadline) {
        // biome-ignore lint/performance/noAwaitInLoops: Sequential test polling is intentional here.
        await readRawBytes(frameDeadline);
        if (buffer.includes("event: error") && buffer.includes("browser_surface_lease_lost")) {
          sawError = true;
          break;
        }
      }
      assert.ok(sawError, "lease loss must surface an error event instead of forwarding the frame");
      assert.ok(!buffer.includes("event: frame"), "no frame may be delivered after the lease is lost");
      assert.ok(!buffer.includes("AFTER_RELEASE"), "the post-release frame payload must never reach the viewer");

      abort.abort();
      await reader.cancel().catch(() => undefined);
      await cancelRun(asUrl, started.run_id, pending.interaction_id);
    }
  );
});

test("attached host stream stops out-of-band events as soon as its lease is lost, before any frame or keepalive", async () => {
  // Frame delivery is gated against hostLeaseIsCurrent(), but url_changed,
  // popup_opened and popup_closed events are a separate delivery path
  // (companion.onEvent) and must be gated the same way. Without the check, a
  // stale viewer can keep receiving the browser's URLs (which can carry
  // tokens or account data) after the lease has moved on, until a later
  // frame or the 15s keepalive ends the stream.
  const connectorId = "https://registry.pdpp.dev/connectors/spotify";
  const leaseManager = makeLeaseManager({ connectorId, hostCdp: true });
  await withHarness(
    { browserSurfaceLeaseManager: leaseManager },
    async ({ asUrl, spotifyManifest, companions }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      const acquired = leaseManager.acquire({ connectorId, profileKey: "profile_dynamic_1", runId: started.run_id });
      const pending = await waitForPendingInteraction(asUrl, started.run_id);
      const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
        body: JSON.stringify({ interaction_id: pending.interaction_id }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(mint.status, 201);
      const body = mint.body as MintBody;

      const abort = new AbortController();
      const sseResp = await fetch(`${asUrl}${body.viewer_path}`, { signal: abort.signal });
      assert.equal(sseResp.status, 200);
      assert.ok(sseResp.body);
      const reader = sseResp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      async function readRawBytes(deadline: number): Promise<void> {
        const { value, done } = await readBeforeDeadline(reader.read(), deadline, "lease-loss stream event");
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
      }
      await readRawBytes(Date.now() + 1000); // prime "attached"
      assert.ok(buffer.includes("event: attached"));
      buffer = "";

      const companion = companions.find((entry) => entry.run_id === started.run_id)?.companion;
      assert.ok(companion);

      leaseManager.release({
        fencingToken: acquired.lease.fencing_token,
        leaseId: acquired.lease.lease_id,
      });
      // Push an out-of-band event immediately after release, before any
      // frame or the 15s keepalive poll.
      companion.pushEvent({ kind: "url_changed", url: "https://secret.example/AFTER_RELEASE_URL" });

      const deadline = Date.now() + 2000;
      let sawError = false;
      while (Date.now() < deadline) {
        // biome-ignore lint/performance/noAwaitInLoops: Sequential test polling is intentional here.
        await readRawBytes(deadline);
        if (buffer.includes("event: error") && buffer.includes("browser_surface_lease_lost")) {
          sawError = true;
          break;
        }
      }
      assert.ok(sawError, "lease loss must surface an error event instead of forwarding the url_changed event");
      assert.ok(!buffer.includes("event: url_changed"), "no url_changed event may be delivered after the lease is lost");
      assert.ok(!buffer.includes("AFTER_RELEASE"), "the post-release URL must never reach the viewer");

      abort.abort();
      await reader.cancel().catch(() => undefined);
      await cancelRun(asUrl, started.run_id, pending.interaction_id);
    }
  );
});

test("host stream attachment and input require the owner session that minted it", async () => {
  const connectorId = "https://registry.pdpp.dev/connectors/spotify";
  const leaseManager = makeLeaseManager({ connectorId, hostCdp: true });
  const password = "stream-owner-test-password";
  await withHarness(
    { browserSurfaceLeaseManager: leaseManager, ownerAuthPassword: password },
    async ({ asUrl, spotifyManifest }) => {
      const ownerCookie = await ownerSessionCookie(asUrl, password);
      const started = await startRun(asUrl, spotifyManifest.connector_id, ownerCookie);
      let interactionId = "int_stream_1";
      try {
        leaseManager.acquire({ connectorId, profileKey: "profile_dynamic_1", runId: started.run_id });
        const pending = await waitForPendingInteraction(asUrl, started.run_id, 5000, ownerCookie);
        interactionId = pending.interaction_id;
        const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
          body: JSON.stringify({ interaction_id: pending.interaction_id }),
          headers: { "Content-Type": "application/json", Cookie: ownerCookie },
          method: "POST",
        });
        assert.equal(mint.status, 201, JSON.stringify(mint.body));
        const body = mint.body as MintBody;
        const unauthenticatedAttach = await fetch(`${asUrl}${body.viewer_path}`);
        assert.equal(unauthenticatedAttach.status, 401);
        await unauthenticatedAttach.body?.cancel();

        const abort = new AbortController();
        const attached = await fetch(`${asUrl}${body.viewer_path}`, {
          headers: { Cookie: ownerCookie },
          signal: abort.signal,
        });
        assert.equal(attached.status, 200);
        const attachmentCookie = presentationAttachmentCookie(attached);
        const input = await fetchJson(`${asUrl}${body.input_path}`, {
          body: JSON.stringify({ action: "click", type: "mouse", x: 1, y: 1 }),
          headers: { "Content-Type": "application/json", Cookie: attachmentCookie },
          method: "POST",
        });
        assert.equal(input.status, 401);
        abort.abort();
        await attached.body?.cancel().catch(() => undefined);
      } finally {
        await cancelRun(asUrl, started.run_id, interactionId, ownerCookie).catch(() => undefined);
      }
    }
  );
});

async function nekoUpgradeStatus(asUrl: string, cookie: string): Promise<number | "upgraded"> {
  const target = new URL("/neko/socket", asUrl);
  return await new Promise((resolve, reject) => {
    const request = http.request({
      headers: { Connection: "Upgrade", ...(cookie ? { Cookie: cookie } : {}), Upgrade: "websocket" },
      host: target.hostname,
      path: target.pathname,
      port: target.port,
    });
    request.once("response", (response) => {
      response.resume();
      response.once("end", () => resolve(response.statusCode ?? 0));
    });
    request.once("upgrade", (_response, socket) => {
      socket.destroy();
      resolve("upgraded");
    });
    request.once("error", reject);
    request.end();
  });
}

test("a connector's live browser stream stays with the owner session that opened it", async () => {
  const password = "stream-owner-test-password";
  await withHarness(
    {
      makeCompanion: makeMockNekoCompanion("http://127.0.0.1:9"),
      ownerAuthPassword: password,
    },
    async ({ asUrl, spotifyManifest }) => {
      const personA = await ownerSessionCookie(asUrl, password);
      const started = await startRun(asUrl, spotifyManifest.connector_id, personA);
      const pending = await waitForPendingInteraction(asUrl, started.run_id, 5000, personA);
      const sseAbort = new AbortController();
      try {
        const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
          body: JSON.stringify({ idempotency_key: "owner-session-scope", interaction_id: pending.interaction_id }),
          headers: { "Content-Type": "application/json", Cookie: personA },
          method: "POST",
        });
        assert.equal(mint.status, 201, JSON.stringify(mint.body));
        const body = mint.body as MintBody;
        const token = encodeURIComponent(body.token ?? "");
        const entry = `${asUrl}/_ref/run-interaction-streams/${token}/neko/session`;

        // Control: the person who opened the stream can use every transport.
        const attached = await fetch(`${asUrl}${body.viewer_path}`, {
          headers: { Cookie: personA, "X-Forwarded-Proto": "https" },
          signal: sseAbort.signal,
        });
        assert.equal(attached.status, 200);
        assert.match(attached.headers.get("set-cookie") ?? "", /; Secure/);
        const attachmentCookie = presentationAttachmentCookie(attached);
        const clipboardInit = (cookie: string) => ({
          body: JSON.stringify({ action: "local_to_remote", text: "copied" }),
          headers: { "Content-Type": "application/json", Cookie: cookie },
          method: "POST",
        });
        const clipboardUrl = `${asUrl}${body.clipboard_path}`;
        assert.equal((await fetch(clipboardUrl, clipboardInit(`${attachmentCookie}; ${personA}`))).status, 202);
        const own = await fetch(entry, { headers: { Cookie: personA } });
        assert.equal(own.status, 200);
        const nekoCookie = (own.headers.get("set-cookie") ?? "").split(";", 1)[0] ?? "";
        assert.match(nekoCookie, REGEXP_5);
        assert.doesNotMatch(own.headers.get("set-cookie") ?? "", /; Secure/);
        const overHttps = await fetch(entry, { headers: { Cookie: personA, "X-Forwarded-Proto": "https" } });
        assert.match(overHttps.headers.get("set-cookie") ?? "", /; Secure/);
        const asA = `${nekoCookie}; ${personA}`;
        assert.equal((await fetch(`${asUrl}/neko/probe`, { headers: { Cookie: asA } })).status, 502);
        assert.equal(await nekoUpgradeStatus(asUrl, asA), 502);
        assert.equal((await fetch(`${asUrl}/neko/__pdpp/status`, { headers: { Cookie: asA } })).status, 200);
        const telemetryUrl = `${asUrl}/_ref/run-interaction-streams/${token}/input-telemetry`;
        assert.equal((await fetch(telemetryUrl, { headers: { Cookie: personA } })).status, 200);
        const viewportUrl = `${asUrl}/_ref/run-interaction-streams/${token}/viewport`;
        const viewportInit = (cookie: string) => ({
          body: JSON.stringify({ height: 600, width: 800 }),
          headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
          method: "POST",
        });
        assert.notEqual((await fetch(viewportUrl, viewportInit(personA))).status, 401);

        // Another session cannot take over the live stream by minting for the same interaction.
        const otherSession = await ownerSessionCookie(asUrl, password);
        const remint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
          body: JSON.stringify({ idempotency_key: "owner-session-scope", interaction_id: pending.interaction_id }),
          headers: { "Content-Type": "application/json", Cookie: otherSession },
          method: "POST",
        });
        assert.equal(remint.status, 409, JSON.stringify(remint.body));
        assert.equal(JSON.stringify(remint.body).includes(body.token ?? "no-token"), false);

        // Person A signs out and person B signs in on the same browser.
        const logout = await fetch(`${asUrl}/owner/logout`, {
          headers: { "Content-Type": "application/json", Cookie: personA },
          method: "POST",
        });
        assert.equal(logout.status, 204);
        const personB = await ownerSessionCookie(asUrl, password);
        assert.notEqual(personB, personA);
        // The attachment person A already had open ends at sign-out.
        const sseReader = attached.body?.getReader();
        assert.ok(sseReader);
        const sseDeadline = Date.now() + 5_000;
        let sseEnded = false;
        while (!sseEnded) {
          // biome-ignore lint/performance/noAwaitInLoops: Reads must stay in order until the stream ends.
          const { done } = await readBeforeDeadline(sseReader.read(), sseDeadline, "stream end after sign-out");
          sseEnded = done;
        }

        const leaks: string[] = [];
        const refused = (who: string, transport: string, status: number | "upgraded") => {
          if (status !== 401) leaks.push(`${who}: ${transport} answered ${status}`);
        };
        for (const [who, owner] of [
          ["person B", personB],
          ["nobody signed in", ""],
        ] as const) {
          const withNeko = owner ? `${nekoCookie}; ${owner}` : nekoCookie;
          const ownerInit: RequestInit = owner ? { headers: { Cookie: owner } } : {};
          refused(who, "neko entry", (await fetch(entry, ownerInit)).status);
          refused(
            who,
            "neko entry redirect",
            (await fetch(`${asUrl}/_ref/run-interaction-streams/${token}/neko`, { ...ownerInit, redirect: "manual" }))
              .status
          );
          refused(who, "http proxy", (await fetch(`${asUrl}/neko/probe`, { headers: { Cookie: withNeko } })).status);
          refused(who, "websocket upgrade", await nekoUpgradeStatus(asUrl, withNeko));
          refused(who, "neko status", (await fetch(`${asUrl}/neko/__pdpp/status`, { headers: { Cookie: withNeko } })).status);
          refused(who, "telemetry", (await fetch(telemetryUrl, ownerInit)).status);
          refused(who, "viewport", (await fetch(viewportUrl, viewportInit(owner))).status);
          refused(
            who,
            "clipboard",
            (await fetch(clipboardUrl, clipboardInit(owner ? `${attachmentCookie}; ${owner}` : attachmentCookie))).status
          );
          const reattach = await fetch(`${asUrl}${body.viewer_path}`, ownerInit);
          await reattach.body?.cancel().catch(() => undefined);
          if (reattach.status === 200) leaks.push(`${who}: stream attach answered 200`);
        }
        assert.deepEqual(leaks, []);
      } finally {
        sseAbort.abort();
        const personC = await ownerSessionCookie(asUrl, password);
        await cancelRun(asUrl, started.run_id, pending.interaction_id, personC).catch(() => undefined);
      }
    }
  );
});

test("signing out closes the n.eko websocket and HTTP proxy connections the owner session had open", async () => {
  const password = "stream-owner-test-password";
  const heldSockets = new Set<import("node:stream").Duplex>();
  let upgradeSeen: () => void = () => undefined;
  const upgraded = new Promise<void>((resolve) => {
    upgradeSeen = resolve;
  });
  let upstreamSocketClosed: () => void = () => undefined;
  const upstreamClosed = new Promise<void>((resolve) => {
    upstreamSocketClosed = resolve;
  });
  let nekoSessionEnded: () => void = () => undefined;
  const sessionEnded = new Promise<void>((resolve) => {
    nekoSessionEnded = resolve;
  });
  const nekoLogouts: string[] = [];
  const cookiesSeenUpstream: string[] = [];
  const upstream = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/neko/api/logout") {
      nekoLogouts.push(String(req.headers.authorization));
      res.writeHead(204);
      res.end();
      nekoSessionEnded();
      return;
    }
    cookiesSeenUpstream.push(String(req.headers.cookie ?? ""));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(": open\n\n");
  });
  upstream.on("upgrade", (req, socket) => {
    heldSockets.add(socket);
    cookiesSeenUpstream.push(String(req.headers.cookie ?? ""));
    // The proxy hanging up shows as the end of this socket's readable side; n.eko then closes its own side.
    socket.once("end", () => {
      upstreamSocketClosed();
      socket.end();
    });
    socket.resume();
    upgradeSeen();
    socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = (upstream.address() as import("node:net").AddressInfo).port;
  try {
    await withHarness(
      {
        isNekoProxyTargetApproved: () => true,
        makeCompanion: makeMockNekoCompanion(`http://127.0.0.1:${upstreamPort}`),
        ownerAuthPassword: password,
      },
      async ({ asUrl, spotifyManifest }) => {
        const personA = await ownerSessionCookie(asUrl, password);
        const started = await startRun(asUrl, spotifyManifest.connector_id, personA);
        const pending = await waitForPendingInteraction(asUrl, started.run_id, 5000, personA);
        try {
          const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
            body: JSON.stringify({ interaction_id: pending.interaction_id }),
            headers: { "Content-Type": "application/json", Cookie: personA },
            method: "POST",
          });
          assert.equal(mint.status, 201, JSON.stringify(mint.body));
          const mintBody = mint.body as MintBody;
          const token = encodeURIComponent(mintBody.token ?? "");
          const attached = await fetch(`${asUrl}${mintBody.viewer_path}`, { headers: { Cookie: personA } });
          assert.equal(attached.status, 200);
          const entry = await fetch(`${asUrl}/_ref/run-interaction-streams/${token}/neko/session`, {
            headers: { Cookie: personA },
          });
          assert.equal(entry.status, 200);
          const cookie = `${(entry.headers.get("set-cookie") ?? "").split(";", 1)[0]}; ${personA}`;

          const target = new URL("/neko/socket?token=neko-session-token", asUrl);
          const socketClosed = new Promise<void>((resolve, reject) => {
            const request = http.request({
              headers: { Connection: "Upgrade", Cookie: cookie, Upgrade: "websocket" },
              host: target.hostname,
              path: `${target.pathname}${target.search}`,
              port: target.port,
            });
            request.once("upgrade", (_response, socket: import("node:stream").Duplex) => {
              socket.once("close", () => resolve());
              socket.resume();
            });
            request.once("response", () => reject(new Error("n.eko websocket upgrade was refused for its own owner")));
            request.once("error", reject);
            request.end();
          });
          const proxied = await fetch(`${asUrl}/neko/stream`, { headers: { Cookie: cookie } });
          assert.equal(proxied.status, 200);
          const reader = proxied.body?.getReader();
          assert.ok(reader);
          await reader.read();
          await waitForCondition(upgraded, "upstream websocket upgrade");

          const logout = await fetch(`${asUrl}/owner/logout`, {
            headers: { "Content-Type": "application/json", Cookie: personA },
            method: "POST",
          });
          assert.equal(logout.status, 204);

          const deadline = Date.now() + 5_000;
          await readBeforeDeadline(socketClosed, deadline, "n.eko websocket close after sign-out");
          // Closing the browser's socket is not enough: n.eko must lose its side too, and the
          // person's n.eko session must end, or a tab left open keeps its live video.
          await readBeforeDeadline(upstreamClosed, deadline, "upstream n.eko socket close after sign-out");
          await readBeforeDeadline(sessionEnded, deadline, "n.eko session end after sign-out");
          assert.deepEqual(nekoLogouts, ["Bearer neko-session-token"]);
          // The owner sign-in cookie proves identity to this server only; n.eko never receives it.
          assert.equal(cookiesSeenUpstream.length >= 2, true, "both the websocket and the HTTP proxy reached n.eko");
          for (const seen of cookiesSeenUpstream) assert.doesNotMatch(seen, /pdpp_owner_session/);
          const outcome = await readBeforeDeadline(
            reader.read().then(
              ({ done }) => (done ? "ended" : "data"),
              () => "errored"
            ),
            deadline,
            "n.eko HTTP stream close after sign-out"
          );
          assert.notEqual(outcome, "data");
        } finally {
          const personB = await ownerSessionCookie(asUrl, password);
          await cancelRun(asUrl, started.run_id, pending.interaction_id, personB).catch(() => undefined);
        }
      }
    );
  } finally {
    for (const socket of heldSockets) socket.destroy();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

/**
 * Park the next owner-session read AFTER it succeeds, so a test can sign the
 * person out while a request is still authorizing (read passed, not yet acted on).
 */
function holdNextOwnerSessionRead() {
  const store = getOwnerSessionStore();
  const original = store.readSession;
  let armed = false;
  let finishedAfterGate = false;
  let reached: () => void = () => undefined;
  let letGo: () => void = () => undefined;
  const hasRead = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  store.readSession = async (idHash, nowSeconds) => {
    const record = await original.call(store, idHash, nowSeconds);
    if (armed) {
      armed = false;
      reached();
      await gate;
      finishedAfterGate = true;
    }
    return record;
  };
  return {
    arm() {
      armed = true;
    },
    hasRead,
    release: letGo,
    restore() {
      store.readSession = original;
    },
    /** True once the held read has been let go and has returned its record. */
    settled: () => finishedAfterGate,
  };
}

for (const transport of ["stream attach", "n.eko websocket", "n.eko HTTP proxy"] as const) {
  test(`a sign-out that lands while a ${transport} is still authorizing closes it`, async () => {
    const password = "stream-owner-test-password";
    const nekoLogouts: string[] = [];
    let nekoSessionEnded: () => void = () => undefined;
    const sessionEnded = new Promise<void>((resolve) => {
      nekoSessionEnded = resolve;
    });
    const upstream = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/neko/api/logout") {
        nekoLogouts.push(String(req.headers.authorization));
        res.writeHead(204);
        res.end();
        nekoSessionEnded();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": open\n\n");
    });
    const heldSockets = new Set<import("node:stream").Duplex>();
    upstream.on("upgrade", (_req, socket) => {
      heldSockets.add(socket);
      socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as import("node:net").AddressInfo).port;
    const hold = holdNextOwnerSessionRead();
    try {
      await withHarness(
        {
          isNekoProxyTargetApproved: () => true,
          makeCompanion: makeMockNekoCompanion(`http://127.0.0.1:${upstreamPort}`),
          ownerAuthPassword: password,
        },
        async ({ asUrl, spotifyManifest }) => {
          const personA = await ownerSessionCookie(asUrl, password);
          const started = await startRun(asUrl, spotifyManifest.connector_id, personA);
          const pending = await waitForPendingInteraction(asUrl, started.run_id, 5000, personA);
          try {
            const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
              body: JSON.stringify({ interaction_id: pending.interaction_id }),
              headers: { "Content-Type": "application/json", Cookie: personA },
              method: "POST",
            });
            assert.equal(mint.status, 201, JSON.stringify(mint.body));
            const mintBody = mint.body as MintBody;
            const token = encodeURIComponent(mintBody.token ?? "");
            let cookie = personA;
            if (transport !== "stream attach") {
              // n.eko entry needs a stream that is already attached.
              const firstAttach = await fetch(`${asUrl}${mintBody.viewer_path}`, { headers: { Cookie: personA } });
              assert.equal(firstAttach.status, 200);
              const entry = await fetch(`${asUrl}/_ref/run-interaction-streams/${token}/neko/session`, {
                headers: { Cookie: personA },
              });
              assert.equal(entry.status, 200);
              cookie = `${(entry.headers.get("set-cookie") ?? "").split(";", 1)[0]}; ${personA}`;
            }

            // The request passes its owner-session read, then person A signs out before it acts on the result.
            hold.arm();
            let outcome: Promise<string>;
            if (transport === "stream attach") {
              outcome = fetch(`${asUrl}${mintBody.viewer_path}`, { headers: { Cookie: personA } }).then(async (response) => {
                const reader = response.body?.getReader();
                if (!reader) return "no body";
                for (;;) {
                  // biome-ignore lint/performance/noAwaitInLoops: Reads must stay in order until the stream ends.
                  const { done } = await reader.read();
                  if (done) return "closed";
                }
              });
            } else if (transport === "n.eko websocket") {
              outcome = new Promise<string>((resolve) => {
                const target = new URL("/neko/socket?token=raced-token", asUrl);
                const request = http.request({
                  headers: { Connection: "Upgrade", Cookie: cookie, Upgrade: "websocket" },
                  host: target.hostname,
                  path: `${target.pathname}${target.search}`,
                  port: target.port,
                });
                request.once("upgrade", (_response, socket: import("node:stream").Duplex) => {
                  socket.once("close", () => resolve("closed"));
                  socket.resume();
                });
                request.once("response", () => resolve("refused"));
                request.once("error", () => resolve("closed"));
                request.end();
              });
            } else {
              outcome = fetch(`${asUrl}/neko/stream`, { headers: { Cookie: cookie } }).then(
                async (response) => {
                  const reader = response.body?.getReader();
                  if (!reader) return "no body";
                  return await reader.read().then(
                    ({ done }) => (done ? "closed" : "data"),
                    () => "closed"
                  );
                },
                () => "closed"
              );
            }
            await waitForCondition(hold.hasRead, `${transport} reached its owner-session read`);
            const logout = await fetch(`${asUrl}/owner/logout`, {
              headers: { "Content-Type": "application/json", Cookie: personA },
              method: "POST",
            });
            assert.equal(logout.status, 204);
            hold.release();
            assert.equal(await readBeforeDeadline(outcome, Date.now() + 5_000, `${transport} close`), "closed");
            if (transport === "n.eko websocket") {
              await readBeforeDeadline(sessionEnded, Date.now() + 5_000, "n.eko session end");
              assert.deepEqual(nekoLogouts, ["Bearer raced-token"]);
            }
          } finally {
            hold.release();
            const personB = await ownerSessionCookie(asUrl, password);
            await cancelRun(asUrl, started.run_id, pending.interaction_id, personB).catch(() => undefined);
          }
        }
      );
    } finally {
      hold.release();
      hold.restore();
      for (const socket of heldSockets) socket.destroy();
      await new Promise((resolve) => upstream.close(resolve));
    }
  });
}

test("mint accepts current no-response browser-surface assistance backed by a leased surface", async () => {
  const connectorId = "https://registry.pdpp.dev/connectors/spotify";
  const leaseManager = makeLeaseManager({ connectorId });
  await withHarness(
    {
      browserSurfaceLeaseManager: leaseManager,
      buildConnector: buildNoResponseBrowserAssistanceConnector,
    },
    async ({ asUrl, spotifyManifest, companions }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      try {
        const acquired = leaseManager.acquire({
          connectorId,
          profileKey: "profile_dynamic_1",
          runId: started.run_id,
        });
        assert.equal(acquired.lease.status, "leased");

        const assistance = await waitForAssistanceRequest(asUrl, started.run_id);
        assert.equal(assistance.data?.assistance_request_id, "asst_stream_1");
        assert.equal(assistance.data?.response_contract, "none");
        assert.equal(assistance.data?.owner_action, "operate_attachment");
        assert.equal(assistance.data?.progress_posture, "blocked");

        const mint = await fetchJson(
          `${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`,
          {
            body: JSON.stringify({
              interaction_id: "asst_stream_1",
              viewport: { height: 600, width: 800 },
            }),
            headers: { "Content-Type": "application/json" },
            method: "POST",
          }
        );
        assert.equal(mint.status, 201, JSON.stringify(mint.body));
        assert.equal((mint.body as MintBody).object, "run_interaction_stream_session");
        assert.equal((mint.body as MintBody).interaction_id, "asst_stream_1");
        assert.equal((mint.body as MintBody).run_id, started.run_id);
        assertNoRawBackendAuthority(mint.body);

        const tracked = companions.find((c) => c.run_id === started.run_id);
        assert.ok(tracked, "companion factory captured the assistance stream");
        assert.ok(tracked.target, "tracked companion has a target");
        assert.equal(tracked.interaction_id, "asst_stream_1");
        assert.equal(tracked.target.backend, "neko");
        assert.equal(tracked.target.lease_id, acquired.lease.lease_id);
        assert.equal(tracked.target.surface_id, acquired.lease.surface_id);
        assert.equal(tracked.target.interaction_id, "asst_stream_1");
        assert.equal(tracked.target.window_settle_endpoint, "http://neko:9222/pdpp/window-settle");
      } finally {
        await fetch(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/cancel`, { method: "POST" });
        await waitForRunTerminal(asUrl, started.run_id);
      }
    }
  );
});

test("mint accepts pending browser interaction backed by a managed browser surface", async () => {
  const connectorId = "https://registry.pdpp.dev/connectors/spotify";
  const leaseManager = makeLeaseManager({ connectorId });
  await withHarness(
    {
      browserSurfaceLeaseManager: leaseManager,
    },
    async ({ asUrl, spotifyManifest, companions }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      try {
        const acquired = leaseManager.acquire({
          connectorId,
          profileKey: "profile_dynamic_1",
          runId: started.run_id,
        });
        assert.equal(acquired.lease.status, "leased");

        const pending = await waitForPendingInteraction(asUrl, started.run_id);
        assert.equal(pending.interaction_id, "int_stream_1");

        const mint = await fetchJson(
          `${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`,
          {
            body: JSON.stringify({
              interaction_id: pending.interaction_id,
              viewport: { height: 600, width: 800 },
            }),
            headers: { "Content-Type": "application/json" },
            method: "POST",
          }
        );
        assert.equal(mint.status, 201, JSON.stringify(mint.body));
        assert.equal((mint.body as MintBody).object, "run_interaction_stream_session");
        assert.equal((mint.body as MintBody).interaction_id, pending.interaction_id);
        assertNoRawBackendAuthority(mint.body);

        const tracked = companions.find((c) => c.run_id === started.run_id);
        assert.ok(tracked, "companion factory captured the pending stream");
        assert.ok(tracked.target, "tracked companion has a target");
        assert.equal(tracked.interaction_id, pending.interaction_id);
        assert.equal(tracked.target.backend, "neko");
        assert.equal(tracked.target.lease_id, acquired.lease.lease_id);
        assert.equal(tracked.target.surface_id, acquired.lease.surface_id);
        assert.equal(tracked.target.interaction_id, pending.interaction_id);
        assert.equal(tracked.target.window_settle_endpoint, "http://neko:9222/pdpp/window-settle");
      } finally {
        await cancelRun(asUrl, started.run_id, "int_stream_1");
      }
    }
  );
});

test("mint derives the presentation endpoint from live behavior rather than surface metadata", async () => {
  const connectorId = "https://registry.pdpp.dev/connectors/spotify";
  const leaseManager = makeLeaseManager({ connectorId, withSettleEndpoint: false });
  const requests: unknown[] = [];
  await withHarness(
    {
      browserSurfaceLeaseManager: leaseManager,
      // biome-ignore lint/suspicious/useAwait: Async callback preserves the dependency contract and rejection timing.
      nekoWindowSettleProbe: async (endpoint) => {
        requests.push(endpoint);
        return { json: async () => ({ height: 900, settled: true, width: 1440 }), ok: true };
      },
    },
    async ({ asUrl, spotifyManifest, companions }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      try {
        const acquired = leaseManager.acquire({ connectorId, profileKey: "profile_dynamic_1", runId: started.run_id });
        assert.equal(acquired.lease.status, "leased");
        const pending = await waitForPendingInteraction(asUrl, started.run_id);
        const mint = await fetchJson(
          `${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`,
          {
            body: JSON.stringify({ interaction_id: pending.interaction_id }),
            headers: { "Content-Type": "application/json" },
            method: "POST",
          }
        );
        assert.equal(mint.status, 201, JSON.stringify(mint.body));
        assert.deepEqual(requests, ["http://neko:9222/pdpp/window-settle"]);
        const tracked = companions.find((companion) => companion.run_id === started.run_id);
        assert.ok(tracked, "companion factory captured the streaming session");
        assert.ok(tracked.target, "tracked companion has a target");
        assert.equal(tracked.target.window_settle_endpoint, "http://neko:9222/pdpp/window-settle");
      } finally {
        await cancelRun(asUrl, started.run_id, "int_stream_1");
      }
    }
  );
});

test("mint fails loudly before viewer creation when the live window-settle behavior is absent", async () => {
  const connectorId = "https://registry.pdpp.dev/connectors/spotify";
  const leaseManager = makeLeaseManager({ connectorId });
  let companionCreated = false;
  await withHarness(
    {
      browserSurfaceLeaseManager: leaseManager,
      makeCompanion() {
        companionCreated = true;
        return createMockCompanion({ browser_session_id: "must-not-create" });
      },
      nekoWindowSettleProbe: async () => ({ json: async () => ({}), ok: false }),
    },
    async ({ asUrl, spotifyManifest }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      try {
        const acquired = leaseManager.acquire({ connectorId, profileKey: "profile_dynamic_1", runId: started.run_id });
        assert.equal(acquired.lease.status, "leased");
        const pending = await waitForPendingInteraction(asUrl, started.run_id);
        const mint = await fetchJson(
          `${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`,
          {
            body: JSON.stringify({ interaction_id: pending.interaction_id }),
            headers: { "Content-Type": "application/json" },
            method: "POST",
          }
        );
        assert.equal(mint.status, 503);
        assert.equal((mint.body as MintBody).error?.code, "managed_surface_window_settle_unavailable");
        assert.match((mint.body as MintBody).error?.message ?? "", REGEXP_1);
        assert.equal(companionCreated, false);
      } finally {
        await cancelRun(asUrl, started.run_id, "int_stream_1");
      }
    }
  );
});

test("managed lifecycle reaches interaction attach after readiness and a manual wait", async () => {
  // The lease manager's `managedConnectors`/surface `connector_id` must match
  // the SAME canonical key the controller's runNow (called directly below,
  // bypassing the route-level canonicalization) actually admits and runs
  // with — a raw URL-form key here would never match the canonical runtime
  // lookup and silently skip the managed browser-surface path entirely.
  const connectorId = canonicalConnectorKey("https://registry.pdpp.dev/connectors/spotify") ?? "spotify";
  // No explicit `connectorInstanceId` is claimed below, so admission
  // materializes the real default-account instance id (a `cin_<hash>` string,
  // never equal to `connectorId`). `readBrowserSurfaceProfileKey`
  // (runtime/browser-surface/profile-key.ts) therefore scopes this run's
  // profile key as `${connectorId}:${connectorInstanceId}` AND the runtime's
  // lease request carries that same connectorInstanceId as `surfaceSubjectId`
  // (run-coordinator.ts's `acquireInitialBrowserSurfaceLease`) — the static
  // surface below must be seeded under BOTH the scoped profile key and the
  // matching surface_subject_id, or the lease can never synchronously match
  // an idle surface (`#findReadyIdleSurface` requires an exact match on both).
  const defaultAccountInstanceId = makeDefaultAccountConnectorInstanceId(OWNER_AUTH_DEFAULT_SUBJECT_ID, connectorId);
  const profileKey = `${connectorId}:${defaultAccountInstanceId}`;
  const leaseManager = makeLeaseManager({
    connectorId,
    profileKey,
    surfaceSubjectId: defaultAccountInstanceId,
  });
  let readinessCalls = 0;
  let attachCalls = 0;
  let companionCreated = false;
  await withHarness(
    {
      browserSurfaceLeaseManager: leaseManager,
      browserSurfaceReadinessProbe: {
        // biome-ignore lint/suspicious/useAwait: Async callback preserves the dependency contract and rejection timing.
        async probe() {
          readinessCalls += 1;
          return { ok: true, pageTargetCount: 1 };
        },
      },
      makeCompanion() {
        companionCreated = true;
        return createMockCompanion({ browser_session_id: "created-after-managed-manual-wait" });
      },
      // biome-ignore lint/suspicious/useAwait: Async callback preserves the dependency contract and rejection timing.
      nekoWindowSettleProbe: async () => {
        attachCalls += 1;
        return { json: async () => ({ height: 900, settled: true, width: 1440 }), ok: true };
      },
    },
    async ({ asUrl, server, spotifyManifest }) => {
      // `server.controller.runNow` is called directly here (bypassing the
      // `/_ref/connectors/:id/run` HTTP route, which canonicalizes the
      // connector id before resolving a namespace). The controller's own
      // admission gate (`admitRunConnection`, wired to the real store in
      // server/index.ts) requires the SAME canonical key the connectors
      // table registered under — a raw URL-form manifest.connector_id 404s
      // as "not registered" against that store. Reuse the same canonical
      // `connectorId` the lease manager above was built with, so the
      // managed browser-surface lookup matches what this run actually admits.
      const started = await server.controller.runNow(connectorId, {
        manifest: spotifyManifest,
        ownerToken: "owner-token",
        runId: "run_readiness_manual_attach",
      });
      assert.equal(started.status, "started");
      const pending = await waitForPendingInteraction(asUrl, started.run_id);
      const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
        body: JSON.stringify({ interaction_id: pending.interaction_id }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(readinessCalls, 1, "preflight readiness must pass before manual_action is exposed");
      assert.equal(attachCalls, 1, "the managed attach gate must re-observe current geometry after the wait");
      assert.equal(mint.status, 201, JSON.stringify(mint.body));
      assert.equal((mint.body as MintBody).object, "run_interaction_stream_session");
      assert.equal(companionCreated, true, "a settled framed surface may attach after the manual wait");
      await cancelRun(asUrl, started.run_id, pending.interaction_id);
    }
  );
});

test("a new app paired with a stale static n.eko container fails loudly before any black-frame viewer can mount", async () => {
  const connectorId = "https://registry.pdpp.dev/connectors/spotify";
  const leaseManager = makeLeaseManager({ connectorId, surfaceMode: "static" });
  let companionCreated = false;
  await withHarness(
    {
      browserSurfaceLeaseManager: leaseManager,
      makeCompanion() {
        companionCreated = true;
        return createMockCompanion({ browser_session_id: "must-not-create-static" });
      },
      nekoWindowSettleProbe: async () => ({ json: async () => ({}), ok: false }),
    },
    async ({ asUrl, spotifyManifest }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      try {
        const acquired = leaseManager.acquire({ connectorId, profileKey: "profile_dynamic_1", runId: started.run_id });
        assert.equal(acquired.lease.status, "leased");
        const pending = await waitForPendingInteraction(asUrl, started.run_id);
        const mint = await fetchJson(
          `${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`,
          {
            body: JSON.stringify({ interaction_id: pending.interaction_id }),
            headers: { "Content-Type": "application/json" },
            method: "POST",
          }
        );
        assert.equal(mint.status, 503);
        assert.equal((mint.body as MintBody).error?.code, "managed_surface_window_settle_unavailable");
        assert.match((mint.body as MintBody).error?.message ?? "", REGEXP_2);
        assert.equal(companionCreated, false, "no stream viewer may be created for a stale static surface");
      } finally {
        await cancelRun(asUrl, started.run_id, "int_stream_1");
      }
    }
  );
});

test("mint capability probe observes the current geometry without changing it", async () => {
  const connectorId = "https://registry.pdpp.dev/connectors/spotify";
  const leaseManager = makeLeaseManager({ connectorId });
  const before = { height: 915, width: 412 };
  let currentScreen = { ...before };
  const requests: URL[] = [];
  await withHarness(
    {
      browserSurfaceLeaseManager: leaseManager,
      // biome-ignore lint/suspicious/useAwait: Async callback preserves the dependency contract and rejection timing.
      nekoWindowSettleProbe: async (endpoint: string) => {
        const url = new URL(endpoint);
        requests.push(url);
        if (url.pathname === "/pdpp/window-settle") {
          // Detect an accidental presentation mutation: the probe must not
          // send synthetic dimensions to the settle endpoint.
          if (url.searchParams.has("width") || url.searchParams.has("height")) {
            currentScreen = {
              height: Number(url.searchParams.get("height")),
              width: Number(url.searchParams.get("width")),
            };
          }
          return { json: async () => ({ settled: true, ...currentScreen }), ok: true };
        }
        throw new Error(`unexpected probe endpoint ${endpoint}`);
      },
    },
    async ({ asUrl, spotifyManifest }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      try {
        const acquired = leaseManager.acquire({ connectorId, profileKey: "profile_dynamic_1", runId: started.run_id });
        assert.equal(acquired.lease.status, "leased");
        const pending = await waitForPendingInteraction(asUrl, started.run_id);
        const mint = await fetchJson(
          `${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`,
          {
            body: JSON.stringify({ interaction_id: pending.interaction_id }),
            headers: { "Content-Type": "application/json" },
            method: "POST",
          }
        );
        assert.equal(mint.status, 201, JSON.stringify(mint.body));
      } finally {
        await cancelRun(asUrl, started.run_id, "int_stream_1");
      }
    }
  );
  assert.deepEqual(currentScreen, before, "pre-attach probing must not resize the shared presentation");
  assert.deepEqual(
    requests.map((url) => `${url.pathname}${url.search}`),
    ["/pdpp/window-settle"]
  );
});

test("mint refuses a stale no-response browser-surface assistance id", async () => {
  const connectorId = "https://registry.pdpp.dev/connectors/spotify";
  const leaseManager = makeLeaseManager({ connectorId });
  await withHarness(
    {
      browserSurfaceLeaseManager: leaseManager,
      buildConnector: buildNoResponseBrowserAssistanceConnector,
    },
    async ({ asUrl, spotifyManifest }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      try {
        leaseManager.acquire({
          connectorId,
          profileKey: "profile_dynamic_1",
          runId: started.run_id,
        });
        await waitForAssistanceRequest(asUrl, started.run_id);

        const mint = await fetchJson(
          `${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`,
          {
            body: JSON.stringify({
              interaction_id: "asst_stream_stale",
              viewport: { height: 600, width: 800 },
            }),
            headers: { "Content-Type": "application/json" },
            method: "POST",
          }
        );
        assert.equal(mint.status, 409);
        assert.equal((mint.body as MintBody).error?.code, "no_pending_interaction");
      } finally {
        await fetch(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/cancel`, { method: "POST" });
        await waitForRunTerminal(asUrl, started.run_id);
      }
    }
  );
});

test("mint refuses current no-response browser-surface assistance without a ready surface", async () => {
  const connectorId = "https://registry.pdpp.dev/connectors/spotify";
  const leaseManager = makeLeaseManager({ connectorId, surfaceHealth: "starting" });
  await withHarness(
    {
      browserSurfaceLeaseManager: leaseManager,
      buildConnector: buildNoResponseBrowserAssistanceConnector,
    },
    async ({ asUrl, spotifyManifest }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      try {
        leaseManager.acquire({
          connectorId,
          profileKey: "profile_dynamic_1",
          runId: started.run_id,
        });
        await waitForAssistanceRequest(asUrl, started.run_id);

        const mint = await fetchJson(
          `${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`,
          {
            body: JSON.stringify({
              interaction_id: "asst_stream_1",
              viewport: { height: 600, width: 800 },
            }),
            headers: { "Content-Type": "application/json" },
            method: "POST",
          }
        );
        assert.equal(mint.status, 503);
        assert.equal((mint.body as MintBody).error?.code, "streaming_companion_unavailable");
      } finally {
        await fetch(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/cancel`, { method: "POST" });
        await waitForRunTerminal(asUrl, started.run_id);
      }
    }
  );
});

test("mint accepts a pending otp interaction for browser-backed verification flows", async () => {
  await withHarness({ kind: "otp" }, async ({ asUrl, spotifyManifest }) => {
    const started = await startRun(asUrl, spotifyManifest.connector_id);
    const pending = await waitForPendingInteraction(asUrl, started.run_id);
    const timeline = (await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/timeline`))
      .body as TimelineBody;
    const assistance = timeline.data.find((event) => event.event_type === "run.assistance_requested");
    assert.equal(assistance?.data?.owner_action, "provide_value");
    assert.equal(assistance?.data?.attachments, undefined);
    const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
      body: JSON.stringify({
        interaction_id: pending.interaction_id,
        viewport: { height: 600, width: 800 },
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(mint.status, 201);
    assert.equal((mint.body as MintBody).object, "run_interaction_stream_session");
    assert.equal((mint.body as MintBody).interaction_id, pending.interaction_id);
    await cancelRun(asUrl, started.run_id, pending.interaction_id);
  });
});

test("mint refuses an interaction kind that does not need browser control", async () => {
  await withHarness({ kind: "credentials" }, async ({ asUrl, spotifyManifest }) => {
    const started = await startRun(asUrl, spotifyManifest.connector_id);
    const pending = await waitForPendingInteraction(asUrl, started.run_id);
    const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
      body: JSON.stringify({ interaction_id: pending.interaction_id }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(mint.status, 409);
    assert.equal((mint.body as MintBody).error?.code, "stream_not_supported_for_kind");
    await cancelRun(asUrl, started.run_id, pending.interaction_id);
  });
});

test("mint refuses a stale interaction id", async () => {
  await withHarness({}, async ({ asUrl, spotifyManifest }) => {
    const started = await startRun(asUrl, spotifyManifest.connector_id);
    const pending = await waitForPendingInteraction(asUrl, started.run_id);
    const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
      body: JSON.stringify({ interaction_id: "int_does_not_match" }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(mint.status, 409);
    assert.equal((mint.body as MintBody).error?.code, "interaction_id_mismatch");
    await cancelRun(asUrl, started.run_id, pending.interaction_id);
  });
});

test("mint with a duplicate idempotency_key returns the same token (defense-in-depth against StrictMode/retry double-mints)", async () => {
  await withHarness({}, async ({ asUrl, spotifyManifest, companions }) => {
    const started = await startRun(asUrl, spotifyManifest.connector_id);
    const pending = await waitForPendingInteraction(asUrl, started.run_id);
    const mintUrl = `${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`;
    const idempotency_key = "fixture-key-001";
    const body = JSON.stringify({
      idempotency_key,
      interaction_id: pending.interaction_id,
      viewport: { height: 600, width: 800 },
    });
    const first = await fetchJson(mintUrl, {
      body,
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(first.status, 201);
    const firstBody = first.body as MintBody;
    assert.equal(firstBody.idempotency_replayed, false);
    const second = await fetchJson(mintUrl, {
      body,
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(second.status, 201);
    const secondBody = second.body as MintBody;
    assert.equal(secondBody.token, firstBody.token);
    assert.equal(secondBody.browser_session_id, firstBody.browser_session_id);
    assert.equal(secondBody.idempotency_replayed, true);
    // Crucially: the duplicate mint must NOT have spawned a second companion;
    // otherwise the original would be torn down at the next attach and the
    // dashboard 401 cascade returns. Filter to companions for this run only —
    // earlier tests in the suite share the harness file but not the server,
    // but the safety belt is cheap.
    const forThisRun = companions.filter((c) => c.run_id === started.run_id);
    assert.equal(forThisRun.length, 1, "duplicate mint must reuse the existing companion");
    await cancelRun(asUrl, started.run_id, pending.interaction_id);
  });
});

test("mint with a different idempotency_key supersedes the prior token (legitimate re-open)", async () => {
  await withHarness({}, async ({ asUrl, spotifyManifest }) => {
    const started = await startRun(asUrl, spotifyManifest.connector_id);
    const pending = await waitForPendingInteraction(asUrl, started.run_id);
    const mintUrl = `${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`;
    const first = await fetchJson(mintUrl, {
      body: JSON.stringify({
        idempotency_key: "first-click",
        interaction_id: pending.interaction_id,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(first.status, 201);
    const firstBody = first.body as MintBody;
    const second = await fetchJson(mintUrl, {
      body: JSON.stringify({
        idempotency_key: "second-click",
        interaction_id: pending.interaction_id,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(second.status, 201);
    const secondBody = second.body as MintBody;
    assert.notEqual(secondBody.token, firstBody.token);
    assert.equal(secondBody.idempotency_replayed, false);
    // Prior token is now invalid for SSE attach.
    const reattach = await fetch(`${asUrl}${firstBody.viewer_path}`);
    assert.ok(reattach.status === 401 || reattach.status === 410);
    await cancelRun(asUrl, started.run_id, pending.interaction_id);
  });
});

test("viewer handoff preserves the direct-CDP target for a replacement attach", async () => {
  let directCdpTargetAvailable = true;
  let forceUnregisterCount = 0;
  const streamingLogger = {
    info(record: unknown) {
      const msg = record && typeof record === "object" ? (record as { msg?: unknown }).msg : undefined;
      if (msg === "run_target_force_unregistered") {
        forceUnregisterCount += 1;
        directCdpTargetAvailable = false;
      }
    },
  };
  await withHarness(
    {
      makeCompanion: ({ browser_session_id }) => {
        const base = createMockCompanion({ browser_session_id });
        const wrapped: MockCompanion = {
          ...base,
          async start(viewport) {
            if (!directCdpTargetAvailable) {
              const error = new Error("No streaming target registered for this run") as Error & { code?: string };
              error.code = "streaming_target_unregistered";
              throw error;
            }
            await base.start(viewport);
          },
        };
        return wrapped;
      },
      registerTarget: true,
      streamingLogger,
    },
    async ({ asUrl, spotifyManifest }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      const pending = await waitForPendingInteraction(asUrl, started.run_id);
      const mintUrl = `${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`;

      const first = await fetchJson(mintUrl, {
        body: JSON.stringify({ idempotency_key: "desktop-viewer", interaction_id: pending.interaction_id }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(first.status, 201);
      const firstBody = first.body as MintBody;

      const firstAbort = new AbortController();
      const firstStream = await fetch(`${asUrl}${firstBody.viewer_path}`, { signal: firstAbort.signal });
      assert.equal(firstStream.status, 200);
      const firstCookie = presentationAttachmentCookie(firstStream);
      assert.ok(firstStream.body, "first SSE response has a body stream");
      const firstReader = firstStream.body.getReader();
      await firstReader.read();

      const second = await fetchJson(mintUrl, {
        body: JSON.stringify({ idempotency_key: "phone-viewer", interaction_id: pending.interaction_id }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(second.status, 201);
      const secondBody = second.body as MintBody;
      assert.notEqual(secondBody.token, firstBody.token);
      assert.equal(
        forceUnregisterCount,
        0,
        "replacing a viewer session must not retire the interaction-owned direct-CDP target"
      );

      firstAbort.abort();
      try {
        await firstReader.cancel();
      } catch {
        /* aborted */
      }

      const secondAbort = new AbortController();
      const secondStream = await fetch(`${asUrl}${secondBody.viewer_path}`, { signal: secondAbort.signal });
      assert.equal(secondStream.status, 200);
      const secondCookie = presentationAttachmentCookie(secondStream);
      assert.ok(secondStream.body, "replacement SSE response has a body stream");
      const secondReader = secondStream.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      async function readEvent(name: string, deadlineMs = 1500): Promise<Record<string, unknown>> {
        const deadline = Date.now() + deadlineMs;
        while (Date.now() < deadline) {
          const block = buffer.indexOf("\n\n");
          if (block !== -1) {
            const event = buffer.slice(0, block);
            buffer = buffer.slice(block + 2);
            if (event.includes("event: error")) {
              throw new Error(`replacement stream emitted an error before ${name}: ${event}`);
            }
            if (event.includes(`event: ${name}`)) {
              const dataLine = event.split("\n").find((line) => line.startsWith("data:"));
              assert.ok(dataLine, `SSE event ${name} is missing a data: line`);
              return JSON.parse(dataLine.slice(5).trim());
            }
            continue;
          }
          // biome-ignore lint/performance/noAwaitInLoops: Sequential test setup and assertion order is intentional.
          const { value, done } = await secondReader.read();
          if (done) {
            break;
          }
          buffer += decoder.decode(value, { stream: true });
        }
        throw new Error(`Did not receive SSE event ${name} in ${deadlineMs}ms`);
      }

      await readEvent("attached");
      const backendReady = await readEvent("backend_ready");
      assert.equal(backendReady.backend, "cdp");

      const staleInput = await fetchJson(`${asUrl}${firstBody.input_path}`, {
        body: JSON.stringify({ action: "click", type: "mouse", x: 1, y: 1 }),
        headers: { "Content-Type": "application/json", Cookie: firstCookie },
        method: "POST",
      });
      assert.equal(staleInput.status, 401, "the superseded viewer bearer must remain fenced");

      const staleClipboard = await fetchJson(`${asUrl}${firstBody.clipboard_path}`, {
        body: JSON.stringify({ action: "local_to_remote", text: "stale" }),
        headers: { "Content-Type": "application/json", Cookie: firstCookie },
        method: "POST",
      });
      assert.equal(staleClipboard.status, 401, "the superseded viewer bearer must fence clipboard writes too");

      const staleClipboardRead = await fetchJson(`${asUrl}${firstBody.clipboard_path}`, {
        body: JSON.stringify({ action: "remote_to_local", requestId: 1 }),
        headers: { "Content-Type": "application/json", Cookie: firstCookie },
        method: "POST",
      });
      assert.equal(staleClipboardRead.status, 401, "the superseded viewer bearer must fence clipboard reads too");

      const currentInput = await fetchJson(`${asUrl}${secondBody.input_path}`, {
        body: JSON.stringify({ action: "click", type: "mouse", x: 2, y: 2 }),
        headers: { "Content-Type": "application/json", Cookie: secondCookie },
        method: "POST",
      });
      assert.equal(currentInput.status, 202);

      const currentClipboard = await fetchJson(`${asUrl}${secondBody.clipboard_path}`, {
        body: JSON.stringify({ action: "local_to_remote", text: "current" }),
        headers: { "Content-Type": "application/json", Cookie: secondCookie },
        method: "POST",
      });
      assert.equal(currentClipboard.status, 202);

      const currentClipboardRead = await fetchJson(`${asUrl}${secondBody.clipboard_path}`, {
        body: JSON.stringify({ action: "remote_to_local", requestId: 2 }),
        headers: { "Content-Type": "application/json", Cookie: secondCookie },
        method: "POST",
      });
      assert.equal(currentClipboardRead.status, 200);

      secondAbort.abort();
      try {
        await secondReader.cancel();
      } catch {
        /* aborted */
      }
      await cancelRun(asUrl, started.run_id, pending.interaction_id);
    }
  );
});

test("presentation-bearer expiry preserves the direct-CDP target for the in-image managed browser", async () => {
  // Regression test for the interactive-login-connector outage: the
  // connector's in-image Chromium (no n.eko) registers a direct-CDP target
  // once via `registerTarget: true` (mirrors the connector's real
  // `manualAction()` call before it emits the manual_action interaction).
  // The presentation session's own bearer TTL is far shorter than the
  // interaction's `timeout_seconds`, so the owner routinely takes longer to
  // view/act than one bearer lifetime. Expiry of that bearer must not evict
  // the registry record the still-pending interaction depends on.
  let forceUnregisterCount = 0;
  const streamingLogger = {
    info(record: unknown) {
      const msg = record && typeof record === "object" ? (record as { msg?: unknown }).msg : undefined;
      if (msg === "run_target_force_unregistered") {
        forceUnregisterCount += 1;
      }
    },
  };
  const clock = createInjectedClock();
  const timers = createInjectedTimers(clock);
  const streamingSessionStore = createStreamingSessionStore({ now: clock.now, ttlMs: 100 });
  await withHarness(
    {
      registerTarget: true,
      streamingClearTimeout: timers.clearTimeout,
      streamingLogger,
      streamingNow: clock.now,
      streamingSessionStore,
      streamingSetTimeout: timers.setTimeout,
      timeoutSeconds: 60,
    },
    async ({ asUrl, spotifyManifest }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      const pending = await waitForPendingInteraction(asUrl, started.run_id);
      const mintUrl = `${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`;

      const first = await fetchJson(mintUrl, {
        body: JSON.stringify({ interaction_id: pending.interaction_id }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(first.status, 201, "first mint against the registered direct-CDP target must succeed");
      const firstBody = first.body as MintBody;

      const abort = new AbortController();
      const stream = await fetch(`${asUrl}${firstBody.viewer_path}`, { signal: abort.signal });
      assert.equal(stream.status, 200);

      // Advance past the bearer TTL and let the scheduled expiry timer fire.
      // The interaction itself is still pending (owner hasn't responded) —
      // only the viewer's presentation bearer has expired.
      clock.advance(101);
      await timers.runDue();
      abort.abort();

      assert.equal(
        forceUnregisterCount,
        0,
        "a presentation bearer expiring must not force-unregister the still-pending interaction's direct-CDP target"
      );

      const second = await fetchJson(mintUrl, {
        body: JSON.stringify({ interaction_id: pending.interaction_id }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(
        second.status,
        201,
        `re-mint after bearer expiry must still find the direct-CDP target ready, got: ${JSON.stringify(second.body)}`
      );

      await cancelRun(asUrl, started.run_id, pending.interaction_id);
    }
  );
});

test("SSE attach delivers an attached event and dispatches frames", async () => {
  await withHarness({}, async ({ asUrl, spotifyManifest, companions }) => {
    const started = await startRun(asUrl, spotifyManifest.connector_id);
    const pending = await waitForPendingInteraction(asUrl, started.run_id);

    const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
      body: JSON.stringify({
        interaction_id: pending.interaction_id,
        viewport: { height: 480, width: 320 },
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(mint.status, 201);
    const mintBody = mint.body as MintBody;
    // biome-ignore lint/style/useDestructuring: Indexed access expresses the protocol field position under test.
    const token = mintBody.token;

    const ac = new AbortController();
    const sseResp = await fetch(`${asUrl}${mintBody.viewer_path}`, { signal: ac.signal });
    assert.equal(sseResp.status, 200);
    assert.match(sseResp.headers.get("content-type") || "", REGEXP_3);
    assert.ok(sseResp.body, "SSE response has a body stream");
    assert.ok(sseResp.body, "SSE response has a body stream");
    const reader = sseResp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    async function readEvent(name: string, deadlineMs = 1500): Promise<Record<string, unknown>> {
      const deadline = Date.now() + deadlineMs;
      while (Date.now() < deadline) {
        const block = buffer.indexOf("\n\n");
        if (block !== -1) {
          const event = buffer.slice(0, block);
          buffer = buffer.slice(block + 2);
          if (event.includes(`event: ${name}`)) {
            const dataLine = event.split("\n").find((line) => line.startsWith("data:"));
            assert.ok(dataLine, `SSE event ${name} is missing a data: line`);
            return JSON.parse(dataLine.slice(5).trim());
          }
          continue;
        }
        // biome-ignore lint/performance/noAwaitInLoops: Sequential test setup and assertion order is intentional.
        const { value, done } = await readBeforeDeadline(reader.read(), deadline, `SSE event ${name}`);
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
      }
      throw new Error(`Did not receive SSE event ${name} in ${deadlineMs}ms`);
    }

    const attached = await readEvent("attached");
    assert.equal(attached.run_id, started.run_id);
    assert.equal(attached.interaction_id, pending.interaction_id);
    assert.deepEqual(attached.viewport, { height: 480, width: 320 });

    const backendReady = await readEvent("backend_ready");
    assert.equal(backendReady.backend, "cdp");
    assert.equal(backendReady.client_config_path, null);
    assert.equal(backendReady.iframe_path, null);
    assertNoRawBackendAuthority(backendReady);

    // Inject a frame via the mock companion and confirm the viewer receives it.
    const tracked = companions.find((c) => c.run_id === started.run_id);
    assert.ok(tracked, "companion factory captured the streaming session");
    let signalFrameAck!: () => void;
    const frameAcked = new Promise<void>((resolve) => {
      signalFrameAck = resolve;
    });
    const originalAckFrame = tracked.companion.ackFrame.bind(tracked.companion);
    tracked.companion.ackFrame = async (sessionId) => {
      await originalAckFrame(sessionId);
      if (sessionId === 7) signalFrameAck();
    };
    tracked.companion.pushFrame({ data: "AA==", metadata: { device_width: 320 }, sessionId: 7 });
    const frame = await readEvent("frame");
    assert.equal(frame.session_id, 7);
    assert.equal(frame.data_base64, "AA==");

    // The route MUST acknowledge each delivered CDP screencast frame, or a
    // real Chromium will stop sending frames after the first one.
    await waitForCondition(frameAcked, "screencast frame 7 acknowledgement");
    assert.ok(
      tracked.companion.cdpCalls.some(
        (c) =>
          c.method === "Page.screencastFrameAck" && (c.params as { sessionId?: number } | undefined)?.sessionId === 7
      ),
      "route must call companion.ackFrame(sessionId) for every delivered frame"
    );

    // Re-attach with the same token must SUCCEED — the viewer's SSE socket
    // can drop transiently (mobile network blip, tab visibility change,
    // dev-mode HMR reload) and the operator must be able to resume frame
    // delivery on the same token without losing the session. The session
    // outlives any single transport. See sessions.js `attach` doc comment
    // and routes.js per-connection vs terminal teardown split.
    const reattach = await fetch(`${asUrl}${mintBody.viewer_path}`);
    assert.equal(reattach.status, 200);
    assert.match(reattach.headers.get("content-type") || "", REGEXP_4);
    try {
      await reattach.body?.cancel();
    } catch {
      /* aborted */
    }

    ac.abort();
    try {
      await reader.cancel();
    } catch {
      /* aborted */
    }

    await cancelRun(asUrl, started.run_id, pending.interaction_id);
    // biome-ignore lint/complexity/noVoid: Explicit fire-and-forget is the behavior under test.
    void token;
  });
});

test("n.eko backend emits bounded, redacted first-load lifecycle observations", async () => {
  let observedUpstreamCookie: string | null = null;
  const upstreamRequests: { cookie: string; method?: string | undefined; url?: string | undefined }[] = [];
  const observations: unknown[] = [];
  const upstream = http.createServer((req, res) => {
    observedUpstreamCookie = req.headers.cookie || "";
    upstreamRequests.push({ cookie: req.headers.cookie || "", method: req.method, url: req.url });
    if (req.url === "/neko/" || req.url?.startsWith("/neko/?")) {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end('<html><head><script src="js/app.js"></script></head><body>ok</body></html>');
      return;
    }
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end(`proxied:${req.method}:${req.url}`);
  });
  await new Promise<void>((resolve, reject) => {
    upstream.once("error", reject);
    upstream.listen(0, "127.0.0.1", () => resolve());
  });
  const upstreamAddress = upstream.address();
  const upstreamPort = typeof upstreamAddress === "object" && upstreamAddress ? upstreamAddress.port : 0;
  const upstreamOrigin = `http://127.0.0.1:${upstreamPort}`;

  try {
    await withHarness(
      {
        makeCompanion: makeMockNekoCompanion(upstreamOrigin),
        streamingLogger: {
          info(record: unknown) {
            observations.push(record);
          },
        },
      },
      async ({ asUrl, spotifyManifest }) => {
        const unauthenticatedProxy = await fetchJson(`${asUrl}/neko/echo`);
        assert.equal(unauthenticatedProxy.status, 401);

        const started = await startRun(asUrl, spotifyManifest.connector_id);
        const pending = await waitForPendingInteraction(asUrl, started.run_id);
        const mint = await fetchJson(
          `${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`,
          {
            body: JSON.stringify({ interaction_id: pending.interaction_id }),
            headers: { "Content-Type": "application/json" },
            method: "POST",
          }
        );
        assert.equal(mint.status, 201);
        const mintBody = mint.body as MintBody;

        const ac = new AbortController();
        const sseResp = await fetch(`${asUrl}${mintBody.viewer_path}`, { signal: ac.signal });
        assert.equal(sseResp.status, 200);
        const controllerCookie = presentationAttachmentCookie(sseResp);
        assert.ok(sseResp.body, "SSE response has a body stream");
        assert.ok(sseResp.body, "SSE response has a body stream");
        const reader = sseResp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        async function readEvent(name: string, deadlineMs = 1500): Promise<Record<string, unknown>> {
          const deadline = Date.now() + deadlineMs;
          while (Date.now() < deadline) {
            const block = buffer.indexOf("\n\n");
            if (block !== -1) {
              const event = buffer.slice(0, block);
              buffer = buffer.slice(block + 2);
              if (event.includes(`event: ${name}`)) {
                const dataLine = event.split("\n").find((line) => line.startsWith("data:"));
                assert.ok(dataLine, `SSE event ${name} is missing a data: line`);
                return JSON.parse(dataLine.slice(5).trim());
              }
              continue;
            }
            // biome-ignore lint/performance/noAwaitInLoops: Sequential test setup and assertion order is intentional.
            const { value, done } = await readBeforeDeadline(reader.read(), deadline, `SSE event ${name}`);
            if (done) {
              break;
            }
            buffer += decoder.decode(value, { stream: true });
          }
          throw new Error(`Did not receive SSE event ${name} in ${deadlineMs}ms`);
        }

        await readEvent("attached");
        const backendReady = await readEvent("backend_ready");
        assert.equal(backendReady.backend, "neko");
        assert.equal(
          backendReady.client_config_path,
          `/_ref/run-interaction-streams/${encodeURIComponent(mintBody.token ?? "")}/neko/session`
        );
        assert.equal(
          backendReady.iframe_path,
          `/_ref/run-interaction-streams/${encodeURIComponent(mintBody.token ?? "")}/neko`
        );
        assert.equal(backendReady.browser_owner_mode, "neko-owned");
        assert.equal(backendReady.stealth_mode, "balanced");
        assertNoRawBackendAuthority(backendReady);

        const clientConfig = await fetch(`${asUrl}${backendReady.client_config_path}`);
        assert.equal(clientConfig.status, 200);
        const clientConfigCookie = clientConfig.headers.get("set-cookie") || "";
        assert.match(clientConfigCookie, REGEXP_5);
        assert.match(clientConfigCookie, REGEXP_6);
        const clientConfigBody = await clientConfig.json();
        assert.deepEqual(clientConfigBody, {
          login: {
            password: "neko",
            username: "user",
          },
          object: "run_interaction_neko_client",
          server_path: "/neko",
          status_path: "/neko/__pdpp/status",
        });
        assertNoRawBackendAuthority(clientConfigBody);

        const entry = await fetch(`${asUrl}${backendReady.iframe_path}`, { redirect: "manual" });
        assert.equal(entry.status, 302);
        const entryLocation = entry.headers.get("location");
        assert.ok(entryLocation, "redirect must carry a location header");
        assert.match(entryLocation, REGEXP_7);
        const entryUrl = new URL(entryLocation, asUrl);
        assert.equal(entryUrl.pathname, "/neko");
        assert.ok(entryUrl.searchParams.get("pdpp_stream"));
        assert.equal(entryUrl.searchParams.get("embed"), "1");
        assert.equal(entryUrl.searchParams.has("usr"), false);
        assert.equal(entryUrl.searchParams.has("pwd"), false);
        const cookie = entry.headers.get("set-cookie") || "";
        assert.match(cookie, REGEXP_8);
        assert.match(cookie, REGEXP_9);

        const statusNoControl = await fetchJson(`${asUrl}/neko/__pdpp/status`, { headers: { cookie } });
        assert.equal(statusNoControl.status, 200);
        assert.deepEqual(statusNoControl.body, {
          control_available: false,
          object: "run_interaction_neko_status",
        });

        const proxiedEntry = await fetch(`${asUrl}${entryLocation}`, { headers: { cookie } });
        assert.equal(proxiedEntry.status, 200);
        const proxiedEntryHtml = await proxiedEntry.text();
        assert.match(proxiedEntryHtml, REGEXP_10);
        assert.match(proxiedEntryHtml, REGEXP_11);
        assert.match(proxiedEntryHtml, REGEXP_12);
        assert.match(proxiedEntryHtml, REGEXP_13);
        assert.match(proxiedEntryHtml, REGEXP_14);
        assert.match(proxiedEntryHtml, REGEXP_15);

        const proxied = await fetch(`${asUrl}/neko/echo?x=1`, { headers: { cookie } });
        assert.equal(proxied.status, 200);
        assert.equal(await proxied.text(), "proxied:GET:/neko/echo?x=1");

        const bearerOnlyMutation = await fetchJson(`${asUrl}/neko/echo`, {
          body: JSON.stringify({ action: "mutate" }),
          headers: { "Content-Type": "application/json", Cookie: cookie },
          method: "POST",
        });
        assert.equal(bearerOnlyMutation.status, 409);
        assert.equal((bearerOnlyMutation.body as MintBody).error?.code, "presentation_attachment_not_controlling");
        assert.equal(
          upstreamRequests.some((request) => request.method === "POST"),
          false,
          "a bearer-derived n.eko cookie alone must not reach a mutating upstream route"
        );

        const controllerMutation = await fetch(`${asUrl}/neko/echo`, {
          body: JSON.stringify({ action: "mutate" }),
          headers: { "Content-Type": "application/json", Cookie: `${cookie}; ${controllerCookie}` },
          method: "POST",
        });
        assert.equal(controllerMutation.status, 200);
        assert.equal(await controllerMutation.text(), "proxied:POST:/neko/echo");

        const observerStream = await fetch(`${asUrl}${(mint.body as MintBody).viewer_path}`);
        assert.equal(observerStream.status, 200);
        await observerStream.body?.cancel();
        const observerGet = await fetch(`${asUrl}/neko/observer`, { headers: { cookie } });
        assert.equal(observerGet.status, 200);
        assert.equal(await observerGet.text(), "proxied:GET:/neko/observer");

        const proxiedRoot = await fetch(`${asUrl}/neko`, { headers: { cookie } });
        assert.equal(proxiedRoot.status, 200);
        const proxiedRootHtml = await proxiedRoot.text();
        assert.match(proxiedRootHtml, REGEXP_16);
        assert.match(proxiedRootHtml, REGEXP_17);
        assert.match(proxiedRootHtml, REGEXP_18);

        const transportEvents = (observations as { event?: string; [key: string]: unknown }[]).filter((record) =>
          record.event?.startsWith("stream_")
        );
        const expectedFirstLoadEvents = [
          "stream_sse_attach_started",
          "stream_backend_ready_emitted",
          "stream_neko_proxy_target_resolved",
          "stream_neko_client_config_issued",
        ];
        for (const event of expectedFirstLoadEvents) {
          assert.equal(
            transportEvents.some((record) => record.event === event),
            true,
            `missing ${event}`
          );
        }
        for (const record of transportEvents) {
          assert.equal(record.run_id, started.run_id);
          assert.equal(record.interaction_id, pending.interaction_id);
          assert.equal(typeof record.browser_session_id, "string");
          assert.equal(JSON.stringify(record).includes(upstreamOrigin), false);
          assert.equal(JSON.stringify(record).includes(mintBody.token ?? ""), false);
        }

        assert.ok(
          !String(observedUpstreamCookie).includes("pdpp_neko_stream="),
          "stream token cookie must not be forwarded to n.eko"
        );
        const [controllerCookieName] = controllerCookie.split("=", 1);
        assert.ok(controllerCookieName, "controller cookie has a name");
        assert.equal(
          upstreamRequests.find((request) => request.method === "POST")?.cookie.includes(controllerCookieName),
          false,
          "controller attachment cookie must not be forwarded to n.eko"
        );

        ac.abort();
        try {
          await reader.cancel();
        } catch {
          /* aborted */
        }
        await cancelRun(asUrl, started.run_id, pending.interaction_id);
      }
    );
  } finally {
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test("n.eko diagnostic observations retain finite target and transport discriminators under repeated upstream failures", async () => {
  const observations: StreamObservation[] = [];
  const secretBackend = "neko://operator:credential@private.example";
  await withHarness(
    {
      makeCompanion: ({ browser_session_id }) => ({
        ...makeMockNekoCompanion("http://127.0.0.1:9")({ browser_session_id }),
        backend: secretBackend,
      }),
      streamingLogger: {
        info(record: StreamObservation) {
          observations.push(record);
        },
      },
    },
    async ({ asUrl, spotifyManifest }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      const pending = await waitForPendingInteraction(asUrl, started.run_id);
      const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
        body: JSON.stringify({ interaction_id: pending.interaction_id }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(mint.status, 201);

      const abort = new AbortController();
      const stream = await fetch(`${asUrl}${(mint.body as MintBody).viewer_path}`, { signal: abort.signal });
      assert.equal(stream.status, 200);
      assert.ok(stream.body, "SSE response has a body stream");
      const reader = stream.body.getReader();
      let sse = "";
      const deadline = Date.now() + 5_000;
      while (!sse.includes("event: backend_ready")) {
        // biome-ignore lint/performance/noAwaitInLoops: Sequential test setup and assertion order is intentional.
        const { done, value } = await readBeforeDeadline(reader.read(), deadline, "backend-ready SSE event");
        assert.equal(done, false, "SSE must reach backend-ready before proxy diagnostics");
        sse += new TextDecoder().decode(value, { stream: true });
      }

      const clientConfig = await fetch(
        `${asUrl}/_ref/run-interaction-streams/${encodeURIComponent((mint.body as MintBody).token ?? "")}/neko/session`
      );
      assert.equal(clientConfig.status, 200);
      const cookie = clientConfig.headers.get("set-cookie");
      assert.ok(cookie);
      for (let attempt = 0; attempt < 100; attempt += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: Sequential test setup and assertion order is intentional.
        const response = await fetch(`${asUrl}/neko/repeated-failure`, { headers: { Cookie: cookie } });
        assert.equal(response.status, 502);
      }
      await requestNekoUpgrade(asUrl, cookie);

      const backendReady = observations.find((record) => record.event === "stream_backend_ready_emitted");
      assert.ok(backendReady, "expected a stream_backend_ready_emitted observation");
      assert.equal(backendReady.backend, "unknown");
      const target = observations.find(
        (record) => record.event === "stream_neko_proxy_target_resolved" && record.stage === "neko_client_config"
      );
      assert.ok(target, "expected a stream_neko_proxy_target_resolved observation");
      assert.deepEqual(target.target_protocol, "http");
      const failures = observations.filter((record) => record.event === "stream_neko_proxy_upstream_failed");
      assert.deepEqual(
        failures
          .map((record) => ({ error_code: record.error_code, stage: record.stage, transport: record.transport ?? "" }))
          .sort((a, b) => a.transport.localeCompare(b.transport)),
        [
          { error_code: "ECONNREFUSED", stage: "neko_proxy_http", transport: "http_proxy" },
          { error_code: "ECONNREFUSED", stage: "neko_proxy_websocket_upgrade", transport: "websocket_upgrade" },
        ]
      );
      assert.ok(observations.length <= 12, "per-session diagnostic key budget must bound 100 failures");
      assert.ok(Math.max(...observations.map((record) => Buffer.byteLength(JSON.stringify(record)))) < 512);
      assert.equal(JSON.stringify(observations).includes(secretBackend), false);

      abort.abort();
      await reader.cancel().catch(() => {
        /* intentionally empty */
      });
      await cancelRun(asUrl, started.run_id, pending.interaction_id);
    }
  );
});

test("n.eko diagnostic observations clamp megabyte companion error codes before logging", async () => {
  const observations: StreamObservation[] = [];
  const megabyteCode = `secret-${"x".repeat(1024 * 1024)}`;
  await withHarness(
    {
      makeCompanion: ({ browser_session_id }) => {
        const companion = makeMockNekoCompanion("http://127.0.0.1:9")({ browser_session_id });
        // biome-ignore lint/suspicious/useAwait: Async callback preserves the dependency contract and rejection timing.
        companion.start = async () => {
          const error: Error & { code?: string } = new Error("companion start failed");
          error.code = megabyteCode;
          throw error;
        };
        return companion;
      },
      streamingLogger: {
        info(record: StreamObservation) {
          observations.push(record);
        },
      },
    },
    async ({ asUrl, spotifyManifest }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      const pending = await waitForPendingInteraction(asUrl, started.run_id);
      const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
        body: JSON.stringify({ interaction_id: pending.interaction_id }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(mint.status, 201);
      const stream = await fetch(`${asUrl}${(mint.body as MintBody).viewer_path}`);
      assert.ok(stream.body, "SSE response has a body stream");
      const reader = stream.body.getReader();
      let sse = "";
      const deadline = Date.now() + 5_000;
      while (!sse.includes("event: error")) {
        // biome-ignore lint/performance/noAwaitInLoops: Sequential test setup and assertion order is intentional.
        const { done, value } = await readBeforeDeadline(reader.read(), deadline, "companion-start error SSE event");
        assert.equal(done, false, "SSE must report the companion start failure");
        sse += new TextDecoder().decode(value, { stream: true });
      }
      const failure = observations.find((record) => record.event === "stream_companion_start_failed");
      assert.ok(failure, "expected a stream_companion_start_failed observation");
      assert.deepEqual(failure.error_code, "unknown");
      assert.ok(Buffer.byteLength(JSON.stringify(failure)) < 512);
      assert.equal(JSON.stringify(failure).includes(megabyteCode), false);
      await reader.cancel().catch(() => {
        /* intentionally empty */
      });
    }
  );
});

test("companion-less invalidation clears the diagnostic key budget before a browser-session id is reused", async () => {
  const observations: StreamObservation[] = [];
  const baseSessionStore = createStreamingSessionStore();
  type StreamingSessionRecord = ReturnType<typeof baseSessionStore.authorize>;
  type MintRequest = Parameters<typeof baseSessionStore.mint>[0];
  let authorizedSession: StreamingSessionRecord | null = null;
  const streamingSessionStore = {
    ...baseSessionStore,
    authorize() {
      return authorizedSession;
    },
    mint(request?: MintRequest) {
      const minted = baseSessionStore.mint(request);
      authorizedSession = minted.session;
      return minted;
    },
  };
  await withHarness(
    {
      makeCompanion: () => null,
      makeStreamingBrowserSessionId: () => "bs_reused_without_companion",
      streamingLogger: {
        info(record: StreamObservation) {
          observations.push(record);
        },
      },
      streamingSessionStore,
    },
    async ({ asUrl, spotifyManifest }) => {
      for (let pass = 0; pass < 2; pass += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: Sequential test setup and assertion order is intentional.
        const started = await startRun(asUrl, spotifyManifest.connector_id);
        const pending = await waitForPendingInteraction(asUrl, started.run_id);
        const mint = await fetchJson(
          `${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`,
          {
            body: JSON.stringify({ interaction_id: pending.interaction_id }),
            headers: { "Content-Type": "application/json" },
            method: "POST",
          }
        );
        assert.equal(mint.status, 201);
        const unavailable = await fetchJson(
          `${asUrl}/_ref/run-interaction-streams/${encodeURIComponent((mint.body as MintBody).token ?? "")}/neko/session`
        );
        assert.equal(unavailable.status, 401);
        assert.equal((unavailable.body as MintBody).error?.code, "companion_unavailable");
        await cancelRun(asUrl, started.run_id, pending.interaction_id);
      }
      const unavailableRecords = observations.filter(
        (record) => record.event === "stream_neko_proxy_target_unavailable"
      );
      assert.equal(unavailableRecords.length, 2);
      assert.deepEqual(
        unavailableRecords.map((record) => record.browser_session_id),
        ["bs_reused_without_companion", "bs_reused_without_companion"]
      );
    }
  );
});

test("n.eko client config allows allocator-approved dynamic origin without exposing backend URLs", async () => {
  const upstream = http.createServer((req, res) => {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end(`proxied:${req.method}:${req.url}`);
  });
  await new Promise<void>((resolve, reject) => {
    upstream.once("error", reject);
    upstream.listen(0, "127.0.0.1", () => resolve());
  });
  const upstreamAddress = upstream.address();
  const upstreamPort = typeof upstreamAddress === "object" && upstreamAddress ? upstreamAddress.port : 0;
  const dynamicOrigin = `http://127.0.0.1:${upstreamPort}/_ref/browser-surfaces/surf_dynamic_1`;

  try {
    await withHarness(
      {
        isNekoProxyTargetApproved(
          target: Record<string, unknown>,
          { session }: { session?: { run_id?: string; interaction_id?: string } }
        ) {
          return (
            session?.run_id &&
            target.origin === dynamicOrigin &&
            target.surface_id === "surf_dynamic_1" &&
            target.lease_id === "lease_dynamic_1" &&
            target.profile_key === "profile_dynamic_1" &&
            target.interaction_id === session.interaction_id
          );
        },
        makeCompanion: ({ browser_session_id, interaction_id }) => ({
          ...makeMockNekoCompanion(dynamicOrigin)({ browser_session_id }),
          getNekoProxyTarget() {
            return {
              interaction_id,
              lease_id: "lease_dynamic_1",
              origin: dynamicOrigin,
              profile_key: "profile_dynamic_1",
              surface_id: "surf_dynamic_1",
            };
          },
        }),
      },
      async ({ asUrl, spotifyManifest }) => {
        const started = await startRun(asUrl, spotifyManifest.connector_id);
        const pending = await waitForPendingInteraction(asUrl, started.run_id);
        const mint = await fetchJson(
          `${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`,
          {
            body: JSON.stringify({ interaction_id: pending.interaction_id }),
            headers: { "Content-Type": "application/json" },
            method: "POST",
          }
        );
        assert.equal(mint.status, 201);

        const ac = new AbortController();
        const sseResp = await fetch(`${asUrl}${(mint.body as MintBody).viewer_path}`, { signal: ac.signal });
        assert.equal(sseResp.status, 200);
        try {
          const clientConfig = await fetchJson(
            `${asUrl}/_ref/run-interaction-streams/${encodeURIComponent((mint.body as MintBody).token ?? "")}/neko/session`
          );
          assert.equal(clientConfig.status, 200, JSON.stringify(clientConfig.body));
          assert.equal((clientConfig.body as MintBody).server_path, "/neko");
          assertNoRawBackendAuthority(clientConfig.body);
          const cookie = clientConfig.headers.get("set-cookie") || "";
          const proxied = await fetch(`${asUrl}/neko/api/room/screen?x=1`, { headers: { cookie } });
          assert.equal(proxied.status, 200);
          assert.equal(await proxied.text(), "proxied:GET:/_ref/browser-surfaces/surf_dynamic_1/api/room/screen?x=1");
        } finally {
          ac.abort();
          await cancelRun(asUrl, started.run_id, pending.interaction_id);
        }
      }
    );
  } finally {
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test("n.eko client config rejects allocator-approved dynamic origin for the wrong interaction", async () => {
  const dynamicOrigin = "http://10.88.0.4:6080/neko";
  await withHarness(
    {
      isNekoProxyTargetApproved(
        target: Record<string, unknown>,
        { session }: { session?: { run_id?: string; interaction_id?: string } }
      ) {
        return target.interaction_id === session?.interaction_id;
      },
      makeCompanion: ({ browser_session_id }) => ({
        ...makeMockNekoCompanion(dynamicOrigin)({ browser_session_id }),
        getNekoProxyTarget() {
          return {
            interaction_id: "int_other",
            lease_id: "lease_dynamic_1",
            origin: dynamicOrigin,
            profile_key: "profile_dynamic_1",
            surface_id: "surf_dynamic_1",
          };
        },
      }),
    },
    async ({ asUrl, spotifyManifest }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      const pending = await waitForPendingInteraction(asUrl, started.run_id);
      const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
        body: JSON.stringify({ interaction_id: pending.interaction_id }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(mint.status, 201);

      const ac = new AbortController();
      const sseResp = await fetch(`${asUrl}${(mint.body as MintBody).viewer_path}`, { signal: ac.signal });
      assert.equal(sseResp.status, 200);
      try {
        const rejected = await fetchJson(
          `${asUrl}/_ref/run-interaction-streams/${encodeURIComponent((mint.body as MintBody).token ?? "")}/neko/session`
        );
        assert.equal(rejected.status, 401);
        assert.equal((rejected.body as MintBody).error?.code, "neko_origin_not_allowed");
      } finally {
        ac.abort();
        await cancelRun(asUrl, started.run_id, pending.interaction_id);
      }
    }
  );
});

test("n.eko client config rejects unapproved dynamic origin", async () => {
  await withHarness(
    {
      isNekoProxyTargetApproved() {
        return false;
      },
      makeCompanion: makeMockNekoCompanion("http://10.88.0.9:6080/neko"),
    },
    async ({ asUrl, spotifyManifest }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      const pending = await waitForPendingInteraction(asUrl, started.run_id);
      const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
        body: JSON.stringify({ interaction_id: pending.interaction_id }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(mint.status, 201);

      const ac = new AbortController();
      const sseResp = await fetch(`${asUrl}${(mint.body as MintBody).viewer_path}`, { signal: ac.signal });
      assert.equal(sseResp.status, 200);
      try {
        const rejected = await fetchJson(
          `${asUrl}/_ref/run-interaction-streams/${encodeURIComponent((mint.body as MintBody).token ?? "")}/neko/session`
        );
        assert.equal(rejected.status, 401);
        assert.equal((rejected.body as MintBody).error?.code, "neko_origin_not_allowed");
      } finally {
        ac.abort();
        await cancelRun(asUrl, started.run_id, pending.interaction_id);
      }
    }
  );
});

test("the built-in browser draws at density 1, whatever the viewer's screen has", async () => {
  const startedViewports: Record<string, unknown>[] = [];
  await withHarness(
    {
      makeCompanion: (args) => ({
        ...makeMockNekoCompanion("http://127.0.0.1:9", { startedViewports })(args),
        backend: "cdp",
      }),
    },
    async ({ asUrl, spotifyManifest }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      const pending = await waitForPendingInteraction(asUrl, started.run_id);
      const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
        body: JSON.stringify({
          interaction_id: pending.interaction_id,
          viewport: { deviceScaleFactor: 2.25, hasTouch: true, height: 819, mobile: true, width: 448 },
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(mint.status, 201);
      const ac = new AbortController();
      const events = await fetch(`${asUrl}${(mint.body as MintBody).viewer_path}`, { signal: ac.signal });
      assert.equal(events.status, 200);
      await events.body?.getReader().read();
      ac.abort();
      assert.deepEqual(startedViewports[0], { deviceScaleFactor: 1, height: 819, width: 448 });
    }
  );
});

test("n.eko viewport dispatch uses one native coordinate space for video and input", async () => {
  const startedViewports: unknown[] = [];
  const dispatchedEvents: {
    type?: string;
    width?: number;
    height?: number;
    screenWidth?: number;
    screenHeight?: number;
    deviceScaleFactor?: number;
    [key: string]: unknown;
  }[] = [];
  await withHarness(
    {
      makeCompanion: makeMockNekoCompanion("http://127.0.0.1:9", {
        dispatchedEvents,
        startedViewports,
      }),
    },
    async ({ asUrl, spotifyManifest }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      const pending = await waitForPendingInteraction(asUrl, started.run_id);
      const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
        body: JSON.stringify({
          interaction_id: pending.interaction_id,
          viewport: {
            deviceScaleFactor: 2.25,
            hasTouch: true,
            height: 819,
            mobile: true,
            screenHeight: 1840,
            screenWidth: 1008,
            width: 448,
          },
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(mint.status, 201);

      const ac = new AbortController();
      const sseResp = await fetch(`${asUrl}${(mint.body as MintBody).viewer_path}`, { signal: ac.signal });
      assert.equal(sseResp.status, 200);
      const attachmentCookie = presentationAttachmentCookie(sseResp);
      assert.ok(sseResp.body, "SSE response has a body stream");
      const reader = sseResp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      async function readEvent(name: string, deadlineMs = 1500): Promise<Record<string, unknown>> {
        const deadline = Date.now() + deadlineMs;
        while (Date.now() < deadline) {
          const block = buffer.indexOf("\n\n");
          if (block !== -1) {
            const event = buffer.slice(0, block);
            buffer = buffer.slice(block + 2);
            if (event.includes(`event: ${name}`)) {
              const dataLine = event.split("\n").find((line) => line.startsWith("data:"));
              assert.ok(dataLine, `SSE event ${name} is missing a data: line`);
              return JSON.parse(dataLine.slice(5).trim());
            }
            continue;
          }
          // biome-ignore lint/performance/noAwaitInLoops: Sequential test setup and assertion order is intentional.
          const { value, done } = await readBeforeDeadline(reader.read(), deadline, `SSE event ${name}`);
          if (done) {
            break;
          }
          buffer += decoder.decode(value, { stream: true });
        }
        throw new Error(`Did not receive SSE event ${name} in ${deadlineMs}ms`);
      }

      await readEvent("backend_ready");
      // mobile / hasTouch / userAgent are intentionally stripped by
      // viewportForCompanionBackend before reaching the companion's start.
      // The stealth-and-input-bouncing rationale lives in
      // docs/reference/neko-stealth-design-brief.md and the inline comment on
      // normalizeViewportForNeko in server/streaming/routes.js. The
      // assertions below reflect the post-strip contract.
      assert.deepEqual(startedViewports[0], {
        deviceScaleFactor: 1,
        height: 819,
        screenHeight: 819,
        screenWidth: 448,
        width: 448,
      });

      const viewport = await fetchJson(`${asUrl}${(mint.body as MintBody).viewport_path}`, {
        body: JSON.stringify({
          deviceScaleFactor: 2.25,
          hasTouch: true,
          height: 364,
          mobile: true,
          screenHeight: 816,
          screenWidth: 2128,
          width: 947,
        }),
        headers: { "Content-Type": "application/json", Cookie: attachmentCookie },
        method: "POST",
      });
      assert.equal(viewport.status, 202);
      assert.deepEqual((viewport.body as MintBody).viewport, {
        deviceScaleFactor: 1,
        height: 364,
        screenHeight: 364,
        screenWidth: 947,
        width: 947,
      });
      assert.ok(
        dispatchedEvents.some(
          (event) =>
            event.type === "viewport" &&
            event.width === 947 &&
            event.height === 364 &&
            event.screenWidth === 947 &&
            event.screenHeight === 364 &&
            event.deviceScaleFactor === 1
        ),
        "n.eko viewport POST must not dispatch a high-DPR virtual screen that breaks native input hit-testing"
      );

      ac.abort();
      try {
        await reader.cancel();
      } catch {
        /* aborted */
      }
      await cancelRun(asUrl, started.run_id, pending.interaction_id);
    }
  );
});

test("n.eko entry can include noauth auto-login query params", async () => {
  await withHarness(
    {
      makeCompanion: makeMockNekoCompanion("http://127.0.0.1:8080"),
      nekoProxyAutoLogin: { password: "1", username: "operator" },
    },
    async ({ asUrl, spotifyManifest }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      const pending = await waitForPendingInteraction(asUrl, started.run_id);
      const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
        body: JSON.stringify({ interaction_id: pending.interaction_id }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(mint.status, 201);

      const ac = new AbortController();
      const sseResp = await fetch(`${asUrl}${(mint.body as MintBody).viewer_path}`, { signal: ac.signal });
      assert.equal(sseResp.status, 200);
      assert.ok(sseResp.body, "SSE response has a body stream");
      const reader = sseResp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      async function readEvent(name: string, deadlineMs = 1500): Promise<Record<string, unknown>> {
        const deadline = Date.now() + deadlineMs;
        while (Date.now() < deadline) {
          const block = buffer.indexOf("\n\n");
          if (block !== -1) {
            const event = buffer.slice(0, block);
            buffer = buffer.slice(block + 2);
            if (event.includes(`event: ${name}`)) {
              const dataLine = event.split("\n").find((line) => line.startsWith("data:"));
              assert.ok(dataLine, `SSE event ${name} is missing a data: line`);
              return JSON.parse(dataLine.slice(5).trim());
            }
            continue;
          }
          // biome-ignore lint/performance/noAwaitInLoops: Sequential test setup and assertion order is intentional.
          const { value, done } = await readBeforeDeadline(reader.read(), deadline, `SSE event ${name}`);
          if (done) {
            break;
          }
          buffer += decoder.decode(value, { stream: true });
        }
        throw new Error(`Did not receive SSE event ${name} in ${deadlineMs}ms`);
      }

      await readEvent("attached");
      const backendReady = await readEvent("backend_ready");
      assert.equal(backendReady.backend, "neko");
      assert.equal(backendReady.browser_owner_mode, "neko-owned");
      assert.equal(backendReady.stealth_mode, "balanced");
      assertNoRawBackendAuthority(backendReady);

      const clientConfig = await fetch(`${asUrl}${backendReady.client_config_path}`);
      assert.equal(clientConfig.status, 200);
      const clientConfigBody = await clientConfig.json();
      assert.deepEqual(clientConfigBody, {
        login: {
          password: "1",
          username: "operator",
        },
        object: "run_interaction_neko_client",
        server_path: "/neko",
        status_path: "/neko/__pdpp/status",
      });
      assertNoRawBackendAuthority(clientConfigBody);

      const entry = await fetch(`${asUrl}${backendReady.iframe_path}`, { redirect: "manual" });
      assert.equal(entry.status, 302);
      const entryLocation = entry.headers.get("location");
      assert.ok(entryLocation, "redirect must carry a location header");
      const entryUrl = new URL(entryLocation, asUrl);
      assert.equal(entryUrl.pathname, "/neko");
      assert.ok(entryUrl.searchParams.get("pdpp_stream"));
      assert.equal(entryUrl.searchParams.get("embed"), "1");
      assert.equal(entryUrl.searchParams.get("usr"), "operator");
      assert.equal(entryUrl.searchParams.get("pwd"), "1");

      ac.abort();
      try {
        await reader.cancel();
      } catch {
        /* aborted */
      }
      await cancelRun(asUrl, started.run_id, pending.interaction_id);
    }
  );
});

test("n.eko status diagnostics are scoped to the n.eko stream cookie", async () => {
  await withHarness(
    {
      makeCompanion: makeMockNekoCompanion("http://127.0.0.1:8080", {
        status: { connected: true, url: "https://example.test/login" },
      }),
    },
    async ({ asUrl, spotifyManifest }) => {
      const unauthorized = await fetchJson(`${asUrl}/neko/__pdpp/status`);
      assert.equal(unauthorized.status, 401);

      const started = await startRun(asUrl, spotifyManifest.connector_id);
      const pending = await waitForPendingInteraction(asUrl, started.run_id);
      const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
        body: JSON.stringify({ interaction_id: pending.interaction_id }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(mint.status, 201);

      const ac = new AbortController();
      const sseResp = await fetch(`${asUrl}${(mint.body as MintBody).viewer_path}`, { signal: ac.signal });
      assert.equal(sseResp.status, 200);
      assert.ok(sseResp.body, "SSE response has a body stream");
      const reader = sseResp.body.getReader();
      await readBeforeDeadline(reader.read(), Date.now() + 5_000, "initial Neko stream attachment");

      const entry = await fetch(
        `${asUrl}/_ref/run-interaction-streams/${encodeURIComponent((mint.body as MintBody).token ?? "")}/neko`,
        {
          redirect: "manual",
        }
      );
      assert.equal(entry.status, 302);
      const cookie = entry.headers.get("set-cookie") || "";
      const status = await fetchJson(`${asUrl}/neko/__pdpp/status`, { headers: { cookie } });
      assert.equal(status.status, 200);
      assert.deepEqual(status.body, {
        control_available: true,
        native_control_available: true,
        object: "run_interaction_neko_status",
        status: { connected: true, url: "https://example.test/login" },
      });

      ac.abort();
      try {
        await reader.cancel();
      } catch {
        /* aborted */
      }
      await cancelRun(asUrl, started.run_id, pending.interaction_id);
    }
  );
});

test("n.eko status keeps native control available separate from strict stealth page CDP", async () => {
  await withHarness(
    {
      makeCompanion: makeMockNekoCompanion("http://127.0.0.1:8080", {
        status: {
          page_cdp_available: false,
          page_cdp_skipped: {
            browser_owner_mode: "neko-owned",
            stealth_mode: "strict",
          },
          screen: { height: 720, width: 1280 },
        },
        stealthMode: "strict",
      }),
    },
    async ({ asUrl, spotifyManifest }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      const pending = await waitForPendingInteraction(asUrl, started.run_id);
      const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
        body: JSON.stringify({ interaction_id: pending.interaction_id }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(mint.status, 201);

      const ac = new AbortController();
      const sseResp = await fetch(`${asUrl}${(mint.body as MintBody).viewer_path}`, { signal: ac.signal });
      assert.equal(sseResp.status, 200);
      assert.ok(sseResp.body, "SSE response has a body stream");
      const reader = sseResp.body.getReader();
      await readBeforeDeadline(reader.read(), Date.now() + 5_000, "initial Neko stream attachment");

      const entry = await fetch(
        `${asUrl}/_ref/run-interaction-streams/${encodeURIComponent((mint.body as MintBody).token ?? "")}/neko`,
        {
          redirect: "manual",
        }
      );
      assert.equal(entry.status, 302);
      const cookie = entry.headers.get("set-cookie") || "";
      const status = await fetchJson(`${asUrl}/neko/__pdpp/status`, { headers: { cookie } });
      assert.equal(status.status, 200);
      assert.deepEqual(status.body, {
        control_available: true,
        native_control_available: true,
        object: "run_interaction_neko_status",
        status: {
          page_cdp_available: false,
          page_cdp_skipped: {
            browser_owner_mode: "neko-owned",
            stealth_mode: "strict",
          },
          screen: { height: 720, width: 1280 },
        },
      });

      ac.abort();
      try {
        await reader.cancel();
      } catch {
        /* aborted */
      }
      await cancelRun(asUrl, started.run_id, pending.interaction_id);
    }
  );
});

test("input POST dispatches to the companion after attach and rejects bad input", async () => {
  await withHarness({}, async ({ asUrl, spotifyManifest, companions }) => {
    const started = await startRun(asUrl, spotifyManifest.connector_id);
    const pending = await waitForPendingInteraction(asUrl, started.run_id);
    const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
      body: JSON.stringify({ interaction_id: pending.interaction_id }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(mint.status, 201);

    // Input without prior attach is refused.
    const earlyInput = await fetchJson(`${asUrl}${(mint.body as MintBody).input_path}`, {
      body: JSON.stringify({ action: "click", type: "mouse", x: 1, y: 1 }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(earlyInput.status, 409);
    assert.equal((earlyInput.body as MintBody).error?.code, "session_not_attached");

    // Attach via SSE.
    const ac = new AbortController();
    const sseResp = await fetch(`${asUrl}${(mint.body as MintBody).viewer_path}`, { signal: ac.signal });
    assert.equal(sseResp.status, 200);
    const attachmentCookie = presentationAttachmentCookie(sseResp);
    assert.ok(sseResp.body, "SSE response has a body stream");
    const reader = sseResp.body.getReader();
    // Prime the stream so the server has run companion.start.
    await readBeforeDeadline(reader.read(), Date.now() + 5_000, "initial stream attachment");

    const tracked = companions.find((c) => c.run_id === started.run_id);
    assert.ok(tracked);

    const click = await fetchJson(`${asUrl}${(mint.body as MintBody).input_path}`, {
      body: JSON.stringify({ action: "click", type: "mouse", x: 42, y: 13 }),
      headers: { "Content-Type": "application/json", Cookie: attachmentCookie },
      method: "POST",
    });
    assert.equal(click.status, 202);
    const trackedInputs = tracked.companion.inputs as InputEvent[];
    assert.ok(trackedInputs.some((e) => e.type === "mouse" && e.action === "click"));

    const paste = await fetchJson(`${asUrl}${(mint.body as MintBody).input_path}`, {
      body: JSON.stringify({ text: "one-time code 123456", type: "paste" }),
      headers: { "Content-Type": "application/json", Cookie: attachmentCookie },
      method: "POST",
    });
    assert.equal(paste.status, 202);
    assert.ok(
      trackedInputs.some((e) => e.type === "paste" && e.text === "one-time code 123456"),
      "paste POST must dispatch to the companion without special route handling"
    );

    const viewport = await fetchJson(`${asUrl}${(mint.body as MintBody).viewport_path}`, {
      body: JSON.stringify({
        deviceScaleFactor: 3,
        height: 844.8,
        mobile: true,
        screenHeight: 1920.8,
        screenWidth: 1080.2,
        width: 390.9,
      }),
      headers: { "Content-Type": "application/json", Cookie: attachmentCookie },
      method: "POST",
    });
    assert.equal(viewport.status, 202);
    // mobile / hasTouch / userAgent are stripped from BOTH backends (cdp
    // and neko) by viewportForCompanionBackend. The original test
    // asserted mobile:true survived for the cdp backend; that was the
    // bug behind the soft-keyboard flicker and the UA/TLS inconsistency
    // Cloudflare Turnstile was detecting. See
    // docs/reference/neko-stealth-design-brief.md for the full rationale.
    assert.deepEqual((viewport.body as MintBody).viewport, {
      deviceScaleFactor: 1,
      height: 844,
      screenHeight: 1920,
      screenWidth: 1080,
      width: 390,
    });
    assert.ok(
      trackedInputs.some(
        (e) =>
          e.type === "viewport" &&
          e.width === 390 &&
          e.height === 844 &&
          e.screenWidth === 1080 &&
          e.screenHeight === 1920 &&
          e.deviceScaleFactor === 1 &&
          // mobile is stripped — see comment above.
          e.mobile === undefined
      ),
      "viewport POST must dispatch the CSS-pixel viewport to the companion"
    );
    assert.ok(
      tracked.companion.cdpCalls.some(
        (c) =>
          c.method === "Page.startScreencast" &&
          (c.params as { maxWidth?: number; maxHeight?: number } | undefined)?.maxWidth === 390 &&
          (c.params as { maxWidth?: number; maxHeight?: number } | undefined)?.maxHeight === 844
      ),
      "viewport POST must restart screencast with the new viewport bounds"
    );

    const badViewport = await fetchJson(`${asUrl}${(mint.body as MintBody).viewport_path}`, {
      body: JSON.stringify({ height: 844, width: 0 }),
      headers: { "Content-Type": "application/json", Cookie: attachmentCookie },
      method: "POST",
    });
    assert.equal(badViewport.status, 400);
    assert.equal((badViewport.body as MintBody).error?.code, "invalid_request");

    const fractionalViewport = await fetchJson(`${asUrl}${(mint.body as MintBody).viewport_path}`, {
      body: JSON.stringify({ height: 844, width: 0.5 }),
      headers: { "Content-Type": "application/json", Cookie: attachmentCookie },
      method: "POST",
    });
    assert.equal(fractionalViewport.status, 400);
    assert.equal((fractionalViewport.body as MintBody).error?.code, "invalid_request");

    const bad = await fetchJson(`${asUrl}${(mint.body as MintBody).input_path}`, {
      body: JSON.stringify({ action: "spin", type: "mouse", x: 0, y: 0 }),
      headers: { "Content-Type": "application/json", Cookie: attachmentCookie },
      method: "POST",
    });
    assert.equal(bad.status, 400);
    assert.equal((bad.body as MintBody).error?.code, "invalid_input");

    const dispatchedBeforeMalformedInput = trackedInputs.length;
    const oversized = await fetchJson(`${asUrl}${(mint.body as MintBody).input_path}`, {
      body: JSON.stringify({ text: "x".repeat(16_385), type: "paste" }),
      headers: { "Content-Type": "application/json", Cookie: attachmentCookie },
      method: "POST",
    });
    assert.equal(oversized.status, 400);
    assert.equal((oversized.body as MintBody).error?.code, "invalid_input");
    assert.equal(trackedInputs.length, dispatchedBeforeMalformedInput, "malformed input must not reach the companion");

    // A nested object in place of a declared numeric field must be rejected
    // before dispatch, not coerced or silently forwarded. Matches the head
    // probe from the security re-check: {type:"pointer",action:"pointermove",x:{nested:"x"},y:1}.
    const dispatchedBeforeNestedObjectInput = trackedInputs.length;
    const nestedObjectField = await fetchJson(`${asUrl}${(mint.body as MintBody).input_path}`, {
      body: JSON.stringify({ action: "pointermove", type: "pointer", x: { nested: "x" }, y: 1 }),
      headers: { "Content-Type": "application/json", Cookie: attachmentCookie },
      method: "POST",
    });
    assert.equal(nestedObjectField.status, 400);
    assert.equal((nestedObjectField.body as MintBody).error?.code, "invalid_input");
    assert.equal(
      trackedInputs.length,
      dispatchedBeforeNestedObjectInput,
      "a nested-object field value must never reach the companion or CDP"
    );

    // Same for an array value in place of a declared field.
    const dispatchedBeforeArrayInput = trackedInputs.length;
    const arrayField = await fetchJson(`${asUrl}${(mint.body as MintBody).input_path}`, {
      body: JSON.stringify({ action: "pointermove", type: "pointer", x: [1, 2], y: 1 }),
      headers: { "Content-Type": "application/json", Cookie: attachmentCookie },
      method: "POST",
    });
    assert.equal(arrayField.status, 400);
    assert.equal((arrayField.body as MintBody).error?.code, "invalid_input");
    assert.equal(trackedInputs.length, dispatchedBeforeArrayInput, "an array field value must never reach the companion or CDP");

    // A required field that is simply missing must also be rejected, not
    // defaulted or forwarded with `undefined`.
    const dispatchedBeforeMissingRequired = trackedInputs.length;
    const missingRequired = await fetchJson(`${asUrl}${(mint.body as MintBody).input_path}`, {
      body: JSON.stringify({ action: "pointerdown", type: "pointer", y: 1 }),
      headers: { "Content-Type": "application/json", Cookie: attachmentCookie },
      method: "POST",
    });
    assert.equal(missingRequired.status, 400);
    assert.equal((missingRequired.body as MintBody).error?.code, "invalid_input");
    assert.equal(
      trackedInputs.length,
      dispatchedBeforeMissingRequired,
      "a missing required field must never reach the companion or CDP"
    );

    // An action outside the type's closed enum must also be rejected.
    const dispatchedBeforeBadAction = trackedInputs.length;
    const badAction = await fetchJson(`${asUrl}${(mint.body as MintBody).input_path}`, {
      body: JSON.stringify({ action: "pointerexplode", type: "pointer", x: 1, y: 1 }),
      headers: { "Content-Type": "application/json", Cookie: attachmentCookie },
      method: "POST",
    });
    assert.equal(badAction.status, 400);
    assert.equal((badAction.body as MintBody).error?.code, "invalid_input");
    assert.equal(trackedInputs.length, dispatchedBeforeBadAction, "an out-of-enum action must never reach the companion or CDP");

    ac.abort();
    try {
      await reader.cancel();
    } catch {
      /* aborted */
    }
    await cancelRun(asUrl, started.run_id, pending.interaction_id);
  });
});

test("SSE delivers multiple frames and acks each, even when ack rejects", async () => {
  // The CDP screencast contract is back-pressured: each frame must be
  // acknowledged before the next is delivered. The route must call
  // companion.ackFrame for every frame and must survive an ack rejection
  // without tearing the SSE response down (the next frame's ack can
  // recover).
  const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-ref-stream-ack-"));
  const connectorPath = buildManualActionConnector(tmpDir, {});
  const ackCalls: unknown[] = [];
  const ackErrors: Error[] = [];
  let signalAllAcks!: () => void;
  const allAcksAttempted = new Promise<void>((resolve) => {
    signalAllAcks = resolve;
  });
  const companionRef: { current: MockCompanion | null } = { current: null };
  const observedPendingRunIds = new Set<string>();
  const failingFactory = ({ browser_session_id }: { browser_session_id: string }): MockCompanion => {
    const base = createMockCompanion({ browser_session_id });
    let frameCount = 0;
    const wrapped: MockCompanion = {
      ...base,
      // biome-ignore lint/suspicious/useAwait: Async callback preserves the dependency contract and rejection timing.
      async ackFrame(sessionId) {
        ackCalls.push(sessionId);
        frameCount += 1;
        if (ackCalls.length === 3) signalAllAcks();
        // Make the second ack reject to prove the route is best-effort.
        if (frameCount === 2) {
          const err = new Error("cdp ack boom");
          ackErrors.push(err);
          throw err;
        }
        return base.ackFrame(sessionId);
      },
      cdpCalls: base.cdpCalls,
      inputs: base.inputs,
      pushFrame: base.pushFrame,
    };
    companionRef.current = wrapped;
    return wrapped;
  };
  try {
    const server = await startServer({
      asPort: 0,
      connectionScopedRunEnvResolver: resolveCredentialFreeFixtureRunEnv,
      connectorPathResolver: () => connectorPath,
      dbPath: ":memory:",
      onInteractionPending: (pending) => {
        observedPendingRunIds.add(pending.run_id);
        observePendingInteraction(pending);
      },
      quiet: true,
      rsPort: 0,
      streamingCompanionFactory: failingFactory,
    });
    const asUrl = `http://localhost:${server.asPort}`;
    serversByAsUrl.set(asUrl, server);
    try {
      const spotifyManifest: SpotifyManifest = withTestHumanInteraction(JSON.parse(readFileSync(join(REFERENCE_IMPL_DIR, "fixtures/seed-manifests/spotify.json"), "utf8")));
      await registerConnector(asUrl, spotifyManifest);
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      const pending = await waitForPendingInteraction(asUrl, started.run_id);
      const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
        body: JSON.stringify({ interaction_id: pending.interaction_id }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(mint.status, 201);

      const ac = new AbortController();
      const sseResp = await fetch(`${asUrl}${(mint.body as MintBody).viewer_path}`, { signal: ac.signal });
      assert.equal(sseResp.status, 200);
      assert.ok(sseResp.body, "SSE response has a body stream");
      const reader = sseResp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      async function readEvent(name: string, deadlineMs = 1500): Promise<Record<string, unknown>> {
        const deadline = Date.now() + deadlineMs;
        while (Date.now() < deadline) {
          const block = buffer.indexOf("\n\n");
          if (block !== -1) {
            const event = buffer.slice(0, block);
            buffer = buffer.slice(block + 2);
            if (event.includes(`event: ${name}`)) {
              const dataLine = event.split("\n").find((line) => line.startsWith("data:"));
              assert.ok(dataLine, `SSE event ${name} is missing a data: line`);
              return JSON.parse(dataLine.slice(5).trim());
            }
            continue;
          }
          // biome-ignore lint/performance/noAwaitInLoops: Sequential test setup and assertion order is intentional.
          const { value, done } = await readBeforeDeadline(reader.read(), deadline, `SSE event ${name}`);
          if (done) {
            break;
          }
          buffer += decoder.decode(value, { stream: true });
        }
        throw new Error(`Did not receive SSE event ${name} in ${deadlineMs}ms`);
      }
      await readEvent("attached");

      const companion = companionRef.current;
      assert.ok(companion, "companion captured");

      // Push three frames. The route should ack all three, with the second
      // ack rejecting (proving best-effort) and the third still arriving.
      companion.pushFrame({ data: "AA==", sessionId: 11 });
      const f1 = await readEvent("frame");
      assert.equal(f1.session_id, 11);

      companion.pushFrame({ data: "AB==", sessionId: 12 });
      const f2 = await readEvent("frame");
      assert.equal(f2.session_id, 12);

      companion.pushFrame({ data: "AC==", sessionId: 13 });
      const f3 = await readEvent("frame");
      assert.equal(f3.session_id, 13);

      // All three acks must have been attempted, even though the second one
      // rejected. The order matters because ack triggers the next frame.
      await waitForCondition(allAcksAttempted, "third frame acknowledgement attempt");
      assert.deepEqual(ackCalls, [11, 12, 13], "route must call ackFrame for every delivered frame");
      assert.equal(ackErrors.length, 1, "second ack rejected — route must remain alive");

      ac.abort();
      try {
        await reader.cancel();
      } catch {
        /* aborted */
      }
      await cancelRun(asUrl, started.run_id, pending.interaction_id);
    } finally {
      for (const runId of observedPendingRunIds) {
        pendingInteractions.delete(runId);
        pendingInteractionWaiters.delete(runId);
      }
      serversByAsUrl.delete(asUrl);
      await closeServer(server);
    }
  } finally {
    rmSync(tmpDir, { force: true, recursive: true });
  }
});

test("mint fails closed with 503 streaming_companion_unavailable when no companion is configured", async () => {
  // Run the server without a streamingCompanionFactory. The default factory
  // is built from the run-target registry resolver — the resolver itself is
  // always present, but the route layer treats `companionFactory == null` as
  // fail-closed, which only happens when no resolver and no factory injection
  // is wired. Here we inject `null` explicitly to exercise the route's
  // fail-closed branch.
  const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-ref-stream-unavail-"));
  const connectorPath = buildManualActionConnector(tmpDir, {});
  const observedPendingRunIds = new Set<string>();
  try {
    const server = await startServer({
      asPort: 0,
      connectionScopedRunEnvResolver: resolveCredentialFreeFixtureRunEnv,
      connectorPathResolver: () => connectorPath,
      dbPath: ":memory:",
      onInteractionPending: (pending) => {
        observedPendingRunIds.add(pending.run_id);
        observePendingInteraction(pending);
      },
      quiet: true,
      rsPort: 0,
      streamingCompanionFactory: null,
    });
    const asUrl = `http://localhost:${server.asPort}`;
    serversByAsUrl.set(asUrl, server);
    try {
      const spotifyManifest = withTestHumanInteraction(JSON.parse(readFileSync(join(REFERENCE_IMPL_DIR, "fixtures/seed-manifests/spotify.json"), "utf8")));
      await registerConnector(asUrl, spotifyManifest);
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      const pending = await waitForPendingInteraction(asUrl, started.run_id);
      const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
        body: JSON.stringify({ interaction_id: pending.interaction_id }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(mint.status, 503);
      assert.equal((mint.body as MintBody).error?.code, "streaming_companion_unavailable");
      assert.match((mint.body as MintBody).error?.message ?? "", REGEXP_19);
      await cancelRun(asUrl, started.run_id, pending.interaction_id);
    } finally {
      for (const runId of observedPendingRunIds) {
        pendingInteractions.delete(runId);
        pendingInteractionWaiters.delete(runId);
      }
      serversByAsUrl.delete(asUrl);
      await closeServer(server);
    }
  } finally {
    rmSync(tmpDir, { force: true, recursive: true });
  }
});

test("input POST with an unknown token returns 401 with a WWW-Authenticate header", async () => {
  // Regression: the 401 path in pdppError() chains `.status(401).header(...)`.
  // Express exposes `res.header()` as an alias of `setHeader`; the transport
  // shim must expose the same so the chain doesn't throw and get converted
  // into a 500 by Fastify (which the user sees as
  // `res.status(...).header is not a function`).
  await withHarness({}, async ({ asUrl }) => {
    const bogus = "not-a-real-token";
    const resp = await fetchJson(`${asUrl}/_ref/run-interaction-streams/${bogus}/input`, {
      body: JSON.stringify({ action: "click", type: "mouse", x: 1, y: 1 }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(resp.status, 401, "unknown token must produce 401, not a transport-level 500");
    // biome-ignore lint/suspicious/noUnnecessaryConditions: Runtime guard protects an untyped external/test boundary.
    assert.equal((resp.body as MintBody)?.error?.type, "invalid_request_error");
    assert.match(resp.headers.get("www-authenticate") || "", REGEXP_20);
  });
});

test("resolving the interaction invalidates streaming and emits a resolved timeline event", async () => {
  await withHarness({}, async ({ asUrl, spotifyManifest }) => {
    const started = await startRun(asUrl, spotifyManifest.connector_id);
    const pending = await waitForPendingInteraction(asUrl, started.run_id);
    const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
      body: JSON.stringify({ interaction_id: pending.interaction_id }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(mint.status, 201);

    // Resolve the interaction → streaming token must be invalidated.
    await fetch(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/interaction`, {
      body: JSON.stringify({ interaction_id: pending.interaction_id, status: "success" }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    await waitForRunTerminal(asUrl, started.run_id);

    const reattach = await fetch(`${asUrl}${(mint.body as MintBody).viewer_path}`);
    assert.ok(reattach.status === 401 || reattach.status === 409 || reattach.status === 410);

    const timeline = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/timeline`);
    const types = (timeline.body as TimelineBody).data.map((e) => e.event_type);
    assert.ok(types.includes("run.stream_session_requested"), "requested event recorded");
    assert.ok(types.includes("run.stream_session_resolved"), "resolved event recorded");

    // Sensitive payload guard: timeline must not carry the streaming token.
    const raw = JSON.stringify(timeline.body);
    assert.ok(!raw.includes((mint.body as MintBody).token ?? ""), "streaming token must never appear in timeline");
  });
});

test("SSE forwards companion out-of-band events as named SSE events", async () => {
  // The cdp adapter exposes `companion.onEvent` for non-frame wire events
  // (URL changes, popup open/close). The SSE route must fan these out as
  // named SSE event types so the viewer's EventSource registers a handler
  // per event name. Existing screencast frames (`event: frame`) must keep
  // flowing.
  await withHarness({}, async ({ asUrl, spotifyManifest, companions }) => {
    const started = await startRun(asUrl, spotifyManifest.connector_id);
    const pending = await waitForPendingInteraction(asUrl, started.run_id);
    const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
      body: JSON.stringify({
        interaction_id: pending.interaction_id,
        viewport: { height: 600, width: 800 },
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(mint.status, 201);

    const ac = new AbortController();
    const sseResp = await fetch(`${asUrl}${(mint.body as MintBody).viewer_path}`, { signal: ac.signal });
    assert.equal(sseResp.status, 200);
    assert.ok(sseResp.body, "SSE response has a body stream");
    const reader = sseResp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    async function readEvent(name: string, deadlineMs = 1500): Promise<Record<string, unknown>> {
      const deadline = Date.now() + deadlineMs;
      while (Date.now() < deadline) {
        const block = buffer.indexOf("\n\n");
        if (block !== -1) {
          const event = buffer.slice(0, block);
          buffer = buffer.slice(block + 2);
          if (event.includes(`event: ${name}`)) {
            const dataLine = event.split("\n").find((line) => line.startsWith("data:"));
            assert.ok(dataLine, `SSE event ${name} is missing a data: line`);
            return JSON.parse(dataLine.slice(5).trim());
          }
          continue;
        }
        // biome-ignore lint/performance/noAwaitInLoops: Sequential test setup and assertion order is intentional.
        const { value, done } = await readBeforeDeadline(reader.read(), deadline, `SSE event ${name}`);
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
      }
      throw new Error(`Did not receive SSE event ${name} in ${deadlineMs}ms`);
    }
    await readEvent("attached");

    const tracked = companions.find((c) => c.run_id === started.run_id);
    assert.ok(tracked);
    assert.equal(typeof tracked.companion.pushEvent, "function", "mock companion exposes pushEvent");

    // url_changed with title.
    tracked.companion.pushEvent({ kind: "url_changed", title: "Sign in", url: "https://example.com/login" });
    const urlEvt = await readEvent("url_changed");
    assert.deepEqual(urlEvt, { title: "Sign in", url: "https://example.com/login" });

    // url_changed without title — title field must be omitted.
    tracked.companion.pushEvent({ kind: "url_changed", url: "https://example.com/dash" });
    const urlEvt2 = await readEvent("url_changed");
    assert.deepEqual(urlEvt2, { url: "https://example.com/dash" });

    // popup_opened.
    tracked.companion.pushEvent({ kind: "popup_opened", targetId: "tg_pop", url: "https://oauth.example.com/" });
    const popOpen = await readEvent("popup_opened");
    assert.deepEqual(popOpen, { targetId: "tg_pop", url: "https://oauth.example.com/" });

    // popup_closed.
    tracked.companion.pushEvent({ kind: "popup_closed", targetId: "tg_pop" });
    const popClose = await readEvent("popup_closed");
    assert.deepEqual(popClose, { targetId: "tg_pop" });

    // Frame stream still works alongside.
    tracked.companion.pushFrame({ data: "AA==", metadata: null, sessionId: 1 });
    const frame = await readEvent("frame");
    assert.equal(frame.session_id, 1);

    ac.abort();
    try {
      await reader.cancel();
    } catch {
      /* aborted */
    }
    await cancelRun(asUrl, started.run_id, pending.interaction_id);
  });
});

test("SSE handler emits keepalive comment pings while idle to prevent timeout", async () => {
  // Fastify keepAliveTimeout defaults to 30 seconds. If no frames flow, the SSE
  // stream would be closed silently. Keepalive comment pings (lines starting with `:`)
  // reset the timer without firing client-side handlers.
  await withHarness({}, async ({ asUrl, spotifyManifest, companions }) => {
    const started = await startRun(asUrl, spotifyManifest.connector_id);
    const pending = await waitForPendingInteraction(asUrl, started.run_id);
    const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
      body: JSON.stringify({
        interaction_id: pending.interaction_id,
        viewport: { height: 600, width: 800 },
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(mint.status, 201);

    const ac = new AbortController();
    const sseResp = await fetch(`${asUrl}${(mint.body as MintBody).viewer_path}`, { signal: ac.signal });
    assert.equal(sseResp.status, 200);
    assert.ok(sseResp.body, "SSE response has a body stream");
    const reader = sseResp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    async function readRawBytes(deadline: number) {
      const { value, done } = await readBeforeDeadline(reader.read(), deadline, "stream frame event");
      if (done) return null;
      buffer += decoder.decode(value, { stream: true });
      return buffer;
    }

    // Read the attachment event to verify the stream is alive before frame delivery.
    await readRawBytes(Date.now() + 5_000);

    // Inject a frame to confirm the handler is still operational.
    const tracked = companions.find((c) => c.run_id === started.run_id);
    assert.ok(tracked, "companion factory captured the streaming session");
    tracked.companion.pushFrame({ data: "TESTFRAME", sessionId: 99 });

    // Read until the frame event arrives, with a named failure bound.
    let foundFrame = false;
    const frameDeadline = Date.now() + 2000;
    while (Date.now() < frameDeadline && !foundFrame) {
      // biome-ignore lint/performance/noAwaitInLoops: Sequential test setup and assertion order is intentional.
      await readRawBytes(frameDeadline);
      // Check if the frame event appears in the accumulated buffer.
      if (buffer.includes("event: frame") && buffer.includes('"session_id":99')) {
        foundFrame = true;
      }
    }
    assert.ok(foundFrame, "handler must deliver frames with keepalive mechanism active");

    ac.abort();
    try {
      await reader.cancel();
    } catch {
      /* aborted */
    }

    await cancelRun(asUrl, started.run_id, pending.interaction_id);
  });
});

// ── Stream-reach give-up beacon ──────────────────────────────────────────────

function reachFailureUrl(asUrl: string, runId: string): string {
  return `${asUrl}/_ref/runs/${encodeURIComponent(runId)}/run-interaction-stream/reach-failure`;
}

// biome-ignore lint/suspicious/useAwait: Async callback preserves the dependency contract and rejection timing.
async function postReachFailure(asUrl: string, runId: string, payload: unknown): Promise<FetchJsonResult> {
  return fetchJson(reachFailureUrl(asUrl, runId), {
    body: JSON.stringify(payload),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
}

function findReachFailedEvent(timelineBody: Partial<TimelineBody> | null): TimelineEvent | null {
  return (timelineBody?.data || []).find((event) => event.event_type === "run.stream_reach_failed") || null;
}

test("reach-failure beacon emits run.stream_reach_failed with the typed reason and http status", async () => {
  await withHarness({}, async ({ asUrl, spotifyManifest }) => {
    const started = await startRun(asUrl, spotifyManifest.connector_id);
    const pending = await waitForPendingInteraction(asUrl, started.run_id);

    const beacon = await postReachFailure(asUrl, started.run_id, {
      http_status: 410,
      interaction_id: pending.interaction_id,
      reason: "companion_unavailable",
    });
    assert.equal(beacon.status, 202);
    assert.equal((beacon.body as MintBody).object, "run_interaction_stream_reach_failure");
    assert.equal((beacon.body as MintBody).reason, "companion_unavailable");
    assert.equal((beacon.body as MintBody).http_status, 410);

    const timeline = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/timeline`);
    const event = findReachFailedEvent(timeline.body as Partial<TimelineBody>);
    assert.ok(event, "run.stream_reach_failed should appear on the run timeline");
    assert.equal(event.interaction_id, pending.interaction_id);
    assert.equal(event.data?.reason, "companion_unavailable");
    assert.equal(event.data?.http_status, 410);
    // A connector run can succeed even when the operator gave up reaching the
    // stream, so the diagnostic must not use a run-terminal failure status.
    assert.notEqual(event.status, "failed");
    assert.notEqual(event.status, "rejected");
    assert.equal(event.status, "stream_reach_failed");
    // No raw backend authority (token, cookie, ws/cdp URL) in the spine data.
    assertNoRawBackendAuthority(event.data);

    await cancelRun(asUrl, started.run_id, pending.interaction_id);
  });
});

test("reach-failure beacon clamps an out-of-set reason to unknown", async () => {
  await withHarness({}, async ({ asUrl, spotifyManifest }) => {
    const started = await startRun(asUrl, spotifyManifest.connector_id);
    const pending = await waitForPendingInteraction(asUrl, started.run_id);

    const beacon = await postReachFailure(asUrl, started.run_id, {
      http_status: 999_999,
      interaction_id: pending.interaction_id,
      reason: "DROP TABLE runs",
    });
    assert.equal(beacon.status, 202);
    assert.equal((beacon.body as MintBody).reason, "unknown");
    // http_status outside 100-599 is dropped to null rather than recorded.
    assert.equal((beacon.body as MintBody).http_status, null);

    const timeline = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/timeline`);
    const event = findReachFailedEvent(timeline.body as Partial<TimelineBody>);
    assert.ok(event, "run.stream_reach_failed should still be emitted");
    assert.equal(event.data?.reason, "unknown");
    assert.equal(event.data?.http_status, null);

    await cancelRun(asUrl, started.run_id, pending.interaction_id);
  });
});

test("reach-failure beacon is rejected when a different interaction is pending", async () => {
  await withHarness({}, async ({ asUrl, spotifyManifest }) => {
    const started = await startRun(asUrl, spotifyManifest.connector_id);
    const pending = await waitForPendingInteraction(asUrl, started.run_id);

    const beacon = await postReachFailure(asUrl, started.run_id, {
      http_status: 401,
      interaction_id: "int_not_the_pending_one",
      reason: "invalid_token",
    });
    assert.equal(beacon.status, 409);
    assert.equal((beacon.body as MintBody).error?.code, "interaction_id_mismatch");

    const timeline = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/timeline`);
    assert.equal(
      findReachFailedEvent(timeline.body as Partial<TimelineBody>),
      null,
      "no event for a mismatched interaction"
    );

    await cancelRun(asUrl, started.run_id, pending.interaction_id);
  });
});

test("reach-failure beacon requires an interaction_id", async () => {
  await withHarness({}, async ({ asUrl, spotifyManifest }) => {
    const started = await startRun(asUrl, spotifyManifest.connector_id);
    const pending = await waitForPendingInteraction(asUrl, started.run_id);

    const beacon = await postReachFailure(asUrl, started.run_id, {
      http_status: 410,
      reason: "session_expired",
    });
    assert.equal(beacon.status, 400);
    assert.equal((beacon.body as MintBody).error?.code, "invalid_request");

    await cancelRun(asUrl, started.run_id, pending.interaction_id);
  });
});

test("only the controlling SSE attachment may rotate the presentation viewport", async () => {
  const dispatched: InputEvent[] = [];
  await withHarness(
    { makeCompanion: makeMockNekoCompanion("http://127.0.0.1:9", { dispatchedEvents: dispatched }) },
    async ({ asUrl, spotifyManifest }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      const pending = await waitForPendingInteraction(asUrl, started.run_id);
      const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
        body: JSON.stringify({ interaction_id: pending.interaction_id }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      const controllerAbort = new AbortController();
      const controllerStream = await fetch(`${asUrl}${(mint.body as MintBody).viewer_path}`, {
        signal: controllerAbort.signal,
      });
      const controllerCookie = presentationAttachmentCookie(controllerStream);
      const observerAbort = new AbortController();
      const observerStream = await fetch(`${asUrl}${(mint.body as MintBody).viewer_path}`, {
        signal: observerAbort.signal,
      });
      assert.equal(observerStream.status, 200);

      const observerViewport = await fetchJson(`${asUrl}${(mint.body as MintBody).viewport_path}`, {
        body: JSON.stringify({ height: 390, width: 844 }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(observerViewport.status, 409);
      assert.equal((observerViewport.body as MintBody).error?.code, "presentation_attachment_not_controlling");
      assert.equal(dispatched.length, 0);

      const observerInput = await fetchJson(`${asUrl}${(mint.body as MintBody).input_path}`, {
        body: JSON.stringify({ action: "click", type: "mouse", x: 4, y: 5 }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(observerInput.status, 409);
      assert.equal((observerInput.body as MintBody).error?.code, "presentation_attachment_not_controlling");
      assert.equal(dispatched.length, 0);

      const controllingViewport = await fetchJson(`${asUrl}${(mint.body as MintBody).viewport_path}`, {
        body: JSON.stringify({ height: 390, width: 844 }),
        headers: { "Content-Type": "application/json", Cookie: controllerCookie },
        method: "POST",
      });
      assert.equal(controllingViewport.status, 202);
      assert.equal(dispatched.filter((event) => event.type === "viewport").length, 1);

      const controllingInput = await fetchJson(`${asUrl}${(mint.body as MintBody).input_path}`, {
        body: JSON.stringify({ action: "click", type: "mouse", x: 4, y: 5 }),
        headers: { "Content-Type": "application/json", Cookie: controllerCookie },
        method: "POST",
      });
      assert.equal(controllingInput.status, 202);
      assert.equal(dispatched.filter((event) => event.type === "mouse").length, 1);

      controllerAbort.abort();
      observerAbort.abort();
      await cancelRun(asUrl, started.run_id, pending.interaction_id);
    }
  );
});

test("two stream sessions in one cookie jar retain session-scoped controller authority", async () => {
  const dispatched: InputEvent[] = [];
  await withHarness(
    {
      makeCompanion: makeMockNekoCompanion("http://127.0.0.1:9", { dispatchedEvents: dispatched }),
      // A browser_session_id is intentionally not globally unique. Reusing it
      // across two live run/interaction pairs must still create two isolated
      // companions; the complete (run, interaction, browser-session) identity
      // is the cache key.
      makeStreamingBrowserSessionId: () => "bs_same_across_runs",
    },
    async ({ asUrl, companions, server, spotifyManifest }) => {
      // Same canonicalization requirement as the direct-`runNow` test above,
      // plus: each run below claims an explicit, literal `connectorInstanceId`
      // that must actually exist in the store for the controller's real-store
      // admission gate to admit it (an unregistered explicit claim 404s as
      // `connector_instance_not_found` rather than materializing a new row —
      // only an omitted selector may do that). Seed both distinct instances
      // up front, matching the pattern in composed-origin.test.ts's
      // `materializeDefaultSpotifyConnection`.
      const connectorId = canonicalConnectorKey(spotifyManifest.connector_id) ?? spotifyManifest.connector_id;
      const now = "2026-07-29T00:00:00.000Z";
      const instanceStore = createSqliteConnectorInstanceStore();
      for (const connectorInstanceId of ["stream_cookie_session_a", "stream_cookie_session_b"]) {
        // biome-ignore lint/performance/noAwaitInLoops: two sequential upserts against the same in-memory store; no concurrency to gain.
        await instanceStore.upsert({
          connectorId,
          connectorInstanceId,
          createdAt: now,
          displayName: connectorInstanceId,
          ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
          sourceBinding: { kind: "test_account", label: connectorInstanceId },
          sourceBindingKey: connectorInstanceId,
          sourceKind: "account",
          status: "active",
          updatedAt: now,
        });
      }
      const [runA, runB] = await Promise.all([
        server.controller.runNow(connectorId, {
          connectorInstanceId: "stream_cookie_session_a",
          manifest: spotifyManifest,
          ownerToken: "owner-token",
          runId: "run_stream_cookie_a",
        }),
        server.controller.runNow(connectorId, {
          connectorInstanceId: "stream_cookie_session_b",
          manifest: spotifyManifest,
          ownerToken: "owner-token",
          runId: "run_stream_cookie_b",
        }),
      ]);
      const [pendingA, pendingB] = await Promise.all([
        waitForPendingInteraction(asUrl, runA.run_id),
        waitForPendingInteraction(asUrl, runB.run_id),
      ]);
      const [mintA, mintB] = await Promise.all(
        [runA, runB].map(async (run: RunNowResult, index: number) => {
          const pending = index === 0 ? pendingA : pendingB;
          const minted = await fetchJson(
            `${asUrl}/_ref/runs/${encodeURIComponent(run.run_id)}/run-interaction-stream`,
            {
              body: JSON.stringify({ interaction_id: pending.interaction_id }),
              headers: { "Content-Type": "application/json" },
              method: "POST",
            }
          );
          assert.equal(minted.status, 201);
          return minted.body as MintBody;
        })
      );
      assert.ok(mintA, "expected a mint result for run A");
      assert.ok(mintB, "expected a mint result for run B");
      assert.equal(companions.length, 2, "same browser_session_id must not reuse a cross-run companion");
      assert.notEqual(companions[0]?.companion, companions[1]?.companion, "companion objects must remain isolated");

      const controllerAbortA = new AbortController();
      const controllerAbortB = new AbortController();
      const observerAbortA = new AbortController();
      try {
        // Attachment authority belongs to the first attachment for each session.
        // Establish each intended controller before attaching the session-A observer;
        // starting all three requests together races the test's own setup, not the
        // session-scoped cookie contract under test.
        const streamA = await fetch(`${asUrl}${mintA.viewer_path}`, { signal: controllerAbortA.signal });
        const streamB = await fetch(`${asUrl}${mintB.viewer_path}`, { signal: controllerAbortB.signal });
        const observerA = await fetch(`${asUrl}${mintA.viewer_path}`, { signal: observerAbortA.signal });
        assert.equal(streamA.status, 200);
        assert.equal(streamB.status, 200);
        assert.equal(observerA.status, 200);
        assert.equal(observerA.headers.get("set-cookie"), null, "observer must not receive controller authority");
        const cookieA = presentationAttachmentCookie(streamA);
        const cookieB = presentationAttachmentCookie(streamB);
        assert.notEqual(cookieA, cookieB, "same browser_session_id still needs distinct attachment values");

        for (const [path, body] of [
          [mintA.viewport_path, { height: 390, width: 844 }],
          [mintA.input_path, { action: "click", type: "mouse", x: 4, y: 5 }],
        ]) {
          // biome-ignore lint/performance/noAwaitInLoops: Sequential test setup and assertion order is intentional.
          const crossSession = await fetchJson(`${asUrl}${path}`, {
            body: JSON.stringify(body),
            headers: { "Content-Type": "application/json", Cookie: cookieB },
            method: "POST",
          });
          assert.equal(crossSession.status, 409);
          assert.equal((crossSession.body as MintBody).error?.code, "presentation_attachment_not_controlling");
        }
        assert.equal(dispatched.length, 0, "another session cookie must not dispatch into session A");

        for (const [path, body] of [
          [mintA.viewport_path, { height: 844, width: 390 }],
          [mintA.input_path, { action: "click", type: "mouse", x: 7, y: 8 }],
        ]) {
          // biome-ignore lint/performance/noAwaitInLoops: Sequential test setup and assertion order is intentional.
          const observerMutation = await fetchJson(`${asUrl}${path}`, {
            body: JSON.stringify(body),
            headers: { "Content-Type": "application/json" },
            method: "POST",
          });
          assert.equal(observerMutation.status, 409);
          assert.equal((observerMutation.body as MintBody).error?.code, "presentation_attachment_not_controlling");
        }
        assert.equal(dispatched.length, 0, "observer/no-cookie attachments stay read-only");

        const ownMutationCases: [string | undefined, string, Record<string, unknown>][] = [
          [mintA.viewport_path, cookieA, { height: 844, width: 390 }],
          [mintA.input_path, cookieA, { action: "click", type: "mouse", x: 9, y: 10 }],
          [mintB.viewport_path, cookieB, { height: 390, width: 844 }],
          [mintB.input_path, cookieB, { action: "click", type: "mouse", x: 11, y: 12 }],
        ];
        for (const [path, cookie, body] of ownMutationCases) {
          // biome-ignore lint/performance/noAwaitInLoops: Sequential test setup and assertion order is intentional.
          const ownMutation = await fetchJson(`${asUrl}${path}`, {
            body: JSON.stringify(body),
            headers: { "Content-Type": "application/json", Cookie: cookie },
            method: "POST",
          });
          assert.equal(ownMutation.status, 202);
        }
        assert.deepEqual(
          dispatched.map((event) => event.type),
          ["viewport", "mouse", "viewport", "mouse"],
          "each session controller alone retains input and viewport authority"
        );
      } finally {
        controllerAbortA.abort();
        controllerAbortB.abort();
        observerAbortA.abort();
        await Promise.all([
          cancelRun(asUrl, runA.run_id, pendingA.interaction_id),
          cancelRun(asUrl, runB.run_id, pendingB.interaction_id),
        ]);
      }
    }
  );
});

test("the controlling stream attachment selects phone portrait and landscape screens, acknowledges the window size, and restores the desktop baseline", async () => {
  const screenSelections: unknown[] = [];
  const windowAcknowledgements: { width: number; height: number; [key: string]: unknown }[] = [];
  await withHarness(
    { makeCompanion: makePhonePresentationCompanion({ screenSelections, windowAcknowledgements }) },
    async ({ asUrl, spotifyManifest }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      const pending = await waitForPendingInteraction(asUrl, started.run_id);
      const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
        body: JSON.stringify({ interaction_id: pending.interaction_id }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      const controllerAbort = new AbortController();
      const controllerStream = await fetch(`${asUrl}${(mint.body as MintBody).viewer_path}`, {
        signal: controllerAbort.signal,
      });
      assert.equal(controllerStream.status, 200);
      const controllerCookie = presentationAttachmentCookie(controllerStream);

      const observerAbort = new AbortController();
      const observerStream = await fetch(`${asUrl}${(mint.body as MintBody).viewer_path}`, {
        signal: observerAbort.signal,
      });
      assert.equal(observerStream.status, 200);
      const observerViewport = await fetchJson(`${asUrl}${(mint.body as MintBody).viewport_path}`, {
        body: JSON.stringify({ height: 915, width: 412 }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(observerViewport.status, 409, "a phone-mode selection needs the owner presentation attachment");

      for (const viewport of [
        { height: 915, width: 412 },
        { height: 412, width: 915 },
      ]) {
        // biome-ignore lint/performance/noAwaitInLoops: Sequential test setup and assertion order is intentional.
        const response = await fetchJson(`${asUrl}${(mint.body as MintBody).viewport_path}`, {
          body: JSON.stringify(viewport),
          headers: { "Content-Type": "application/json", Cookie: controllerCookie },
          method: "POST",
        });
        assert.equal(response.status, 202);
        assert.deepEqual(
          { height: (response.body as MintBody).viewport?.height, width: (response.body as MintBody).viewport?.width },
          viewport
        );
      }

      const resolved = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/interaction`, {
        body: JSON.stringify({ interaction_id: pending.interaction_id, status: "success" }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(resolved.status, 202);
      await waitForRunTerminal(asUrl, started.run_id);

      assert.deepEqual(screenSelections, [
        { height: 1104, rate: 30, width: 504 },
        { height: 412, rate: 30, width: 915 },
        { height: 900, rate: 30, width: 1440 },
      ]);
      assert.deepEqual(
        windowAcknowledgements.map(({ width, height }) => ({ height, width })),
        [
          { height: 915, width: 412 },
          { height: 412, width: 915 },
        ]
      );

      controllerAbort.abort();
      observerAbort.abort();
    }
  );
});

test("controller-cookie reconnect keeps viewport updates ordered while an observer remains read-only", async () => {
  const dispatchStarted: unknown[] = [];
  const dispatched: InputEvent[] = [];
  let signalSecondViewportQueued!: () => void;
  const secondViewportQueued = new Promise<void>((resolve) => {
    signalSecondViewportQueued = resolve;
  });
  let viewportQueueCount = 0;
  let signalDispatchStarted: () => void = () => undefined;
  const firstDispatchStarted = new Promise<void>((resolve) => {
    signalDispatchStarted = resolve;
  });
  let releaseFirstDispatch: () => void = () => {
    throw new Error("releaseFirstDispatch not yet assigned");
  };
  const firstDispatch = new Promise<void>((resolve) => {
    releaseFirstDispatch = resolve;
  });
  await withHarness(
    {
      onStreamingViewportQueued() {
        viewportQueueCount += 1;
        if (viewportQueueCount === 2) signalSecondViewportQueued();
      },
      makeCompanion: ({ browser_session_id }) => ({
        async ackFrame() {
          /* intentionally empty */
        },
        backend: "neko",
        browser_session_id,
        async dispatch(event: InputEvent) {
          if (event.type !== "viewport") {
            return;
          }
          dispatchStarted.push(event);
          if (dispatchStarted.length === 1) {
            signalDispatchStarted();
            await firstDispatch;
          }
          dispatched.push(event);
        },
        getNekoProxyTarget() {
          return { origin: "http://127.0.0.1:9" };
        },
        onEvent() {
          return () => {
            /* intentionally empty */
          };
        },
        onFrame() {
          return () => {
            /* intentionally empty */
          };
        },
        async start() {
          /* intentionally empty */
        },
        async stop() {
          /* intentionally empty */
        },
      }),
    },
    async ({ asUrl, spotifyManifest }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      const pending = await waitForPendingInteraction(asUrl, started.run_id);
      const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
        body: JSON.stringify({ interaction_id: pending.interaction_id }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      const initialControllerAbort = new AbortController();
      const initialController = await fetch(`${asUrl}${(mint.body as MintBody).viewer_path}`, {
        signal: initialControllerAbort.signal,
      });
      const controllerCookie = presentationAttachmentCookie(initialController);
      initialControllerAbort.abort();

      const controllerAbort = new AbortController();
      const observerAbort = new AbortController();
      // biome-ignore lint/suspicious/noEvolvingTypes: Accumulator evolves through deliberately heterogeneous fixture data.
      // biome-ignore lint/suspicious/noImplicitAnyLet: Fixture accumulator is intentionally inferred from runtime test data.
      let portrait;
      // biome-ignore lint/suspicious/noEvolvingTypes: Accumulator evolves through deliberately heterogeneous fixture data.
      // biome-ignore lint/suspicious/noImplicitAnyLet: Fixture accumulator is intentionally inferred from runtime test data.
      let landscape;
      try {
        const controllerReconnect = await fetch(`${asUrl}${(mint.body as MintBody).viewer_path}`, {
          headers: { Cookie: controllerCookie },
          signal: controllerAbort.signal,
        });
        assert.equal(controllerReconnect.status, 200);
        const observerStream = await fetch(`${asUrl}${(mint.body as MintBody).viewer_path}`, {
          signal: observerAbort.signal,
        });
        assert.equal(observerStream.status, 200);

        const observerViewport = await fetchJson(`${asUrl}${(mint.body as MintBody).viewport_path}`, {
          body: JSON.stringify({ height: 390, width: 844 }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        });
        assert.equal(observerViewport.status, 409);
        assert.equal((observerViewport.body as MintBody).error?.code, "presentation_attachment_not_controlling");

        portrait = fetchJson(`${asUrl}${(mint.body as MintBody).viewport_path}`, {
          body: JSON.stringify({ height: 844, width: 390 }),
          headers: { "Content-Type": "application/json", Cookie: controllerCookie },
          method: "POST",
        });
        await waitForCondition(firstDispatchStarted, "first controller viewport must reach the companion");

        landscape = fetchJson(`${asUrl}${(mint.body as MintBody).viewport_path}`, {
          body: JSON.stringify({ height: 390, width: 844 }),
          headers: { "Content-Type": "application/json", Cookie: controllerCookie },
          method: "POST",
        });
        await waitForCondition(secondViewportQueued, "second controller viewport enters the serialized queue");
        assert.equal(
          dispatchStarted.length,
          1,
          "later controller viewport must not interleave before the first dispatch"
        );
      } finally {
        releaseFirstDispatch();
        await Promise.allSettled([portrait, landscape]);
        controllerAbort.abort();
        observerAbort.abort();
      }

      const [portraitAck, landscapeAck] = await Promise.all([portrait, landscape]);
      assert.equal(portraitAck.status, 202);
      assert.equal(landscapeAck.status, 202);
      assert.deepEqual(
        dispatched.map((event) => [event.width, event.height]),
        [
          [390, 844],
          [844, 390],
        ]
      );
      await cancelRun(asUrl, started.run_id, pending.interaction_id);
    }
  );
});

test("interaction response waits for presentation restoration before connector resume", async () => {
  let releaseStop: () => void = () => {
    throw new Error("releaseStop not yet assigned");
  };
  let stopStarted = false;
  let signalStopStarted!: () => void;
  const stopStartedSignal = new Promise<void>((resolve) => {
    signalStopStarted = resolve;
  });
  const stopGate = new Promise<void>((resolve) => {
    releaseStop = resolve;
  });
  await withHarness(
    {
      makeCompanion: ({ browser_session_id }) => ({
        async ackFrame() {
          /* intentionally empty */
        },
        backend: "neko",
        browser_session_id,
        async dispatch() {
          /* intentionally empty */
        },
        getNekoProxyTarget() {
          return { origin: "http://127.0.0.1:9" };
        },
        onEvent() {
          return () => {
            /* intentionally empty */
          };
        },
        onFrame() {
          return () => {
            /* intentionally empty */
          };
        },
        async start() {
          /* intentionally empty */
        },
        async stop() {
          stopStarted = true;
          signalStopStarted();
          await stopGate;
        },
      }),
    },
    async ({ asUrl, spotifyManifest }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      const pending = await waitForPendingInteraction(asUrl, started.run_id);
      const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
        body: JSON.stringify({ interaction_id: pending.interaction_id }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      const abort = new AbortController();
      const stream = await fetch(`${asUrl}${(mint.body as MintBody).viewer_path}`, { signal: abort.signal });
      assert.equal(stream.status, 200);

      let settled = false;
      const response = fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/interaction`, {
        body: JSON.stringify({ interaction_id: pending.interaction_id, status: "success" }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }).finally(() => {
        settled = true;
      });
      await waitForCondition(stopStartedSignal, "presentation restore starts after the interaction response");
      assert.equal(stopStarted, true);
      assert.equal(settled, false, "HTTP acknowledgement must not precede presentation restore");
      releaseStop();
      const acknowledged = await response;
      assert.equal(acknowledged.status, 202);
      await waitForRunTerminal(asUrl, started.run_id);
      abort.abort();
    }
  );
});

test("interaction timeout waits for presentation restoration before the runtime commits its terminal response", async () => {
  let releaseStop: () => void = () => {
    throw new Error("releaseStop not yet assigned");
  };
  let stopStarted = false;
  let signalStopStarted!: () => void;
  const stopStartedSignal = new Promise<void>((resolve) => {
    signalStopStarted = resolve;
  });
  const interactionTimeouts = createManualTimeouts();
  const stopGate = new Promise<void>((resolve) => {
    releaseStop = resolve;
  });
  await withHarness(
    {
      interactionTimeoutTimers: interactionTimeouts,
      makeCompanion: ({ browser_session_id }) => ({
        async ackFrame() {
          /* intentionally empty */
        },
        backend: "neko",
        browser_session_id,
        async dispatch() {
          /* intentionally empty */
        },
        getNekoProxyTarget() {
          return { origin: "http://127.0.0.1:9" };
        },
        onEvent() {
          return () => {
            /* intentionally empty */
          };
        },
        onFrame() {
          return () => {
            /* intentionally empty */
          };
        },
        async start() {
          /* intentionally empty */
        },
        async stop() {
          stopStarted = true;
          signalStopStarted();
          await stopGate;
        },
      }),
      timeoutSeconds: 1,
    },
    async ({ asUrl, spotifyManifest }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      const pending = await waitForPendingInteraction(asUrl, started.run_id);
      const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
        body: JSON.stringify({ interaction_id: pending.interaction_id }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      const abort = new AbortController();
      const stream = await fetch(`${asUrl}${(mint.body as MintBody).viewer_path}`, { signal: abort.signal });
      assert.equal(stream.status, 200);

      await waitForCondition(interactionTimeouts.firstScheduled, "runtime registers the interaction timeout");
      interactionTimeouts.fireFirst();
      await waitForCondition(stopStartedSignal, "timed-out interaction starts presentation restore");
      assert.equal(stopStarted, true);
      const beforeRestore = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/timeline`);
      assert.equal(
        (beforeRestore.body as TimelineBody).data.some((event) => event.event_type === "run.interaction_completed"),
        false
      );
      releaseStop();
      const terminal = await waitForRunTerminal(asUrl, started.run_id);
      assert.equal(
        terminal.data.some((event) => event.event_type === "run.interaction_completed"),
        true
      );
      abort.abort();
    }
  );
});

test("restore failure cancels the run instead of resuming against the mutated presentation", async () => {
  await withHarness(
    {
      makeCompanion: ({ browser_session_id }) => ({
        async ackFrame() {
          /* intentionally empty */
        },
        backend: "neko",
        browser_session_id,
        async dispatch() {
          /* intentionally empty */
        },
        getNekoProxyTarget() {
          return { origin: "http://127.0.0.1:9" };
        },
        onEvent() {
          return () => {
            /* intentionally empty */
          };
        },
        onFrame() {
          return () => {
            /* intentionally empty */
          };
        },
        async start() {
          /* intentionally empty */
        },
        // biome-ignore lint/suspicious/useAwait: Async callback preserves the dependency contract and rejection timing.
        async stop() {
          const err: Error & { code?: string } = new Error("restore rejected");
          err.code = "neko_screen_restore_failed";
          throw err;
        },
      }),
    },
    async ({ asUrl, spotifyManifest }) => {
      const started = await startRun(asUrl, spotifyManifest.connector_id);
      const pending = await waitForPendingInteraction(asUrl, started.run_id);
      const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
        body: JSON.stringify({ interaction_id: pending.interaction_id }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      const abort = new AbortController();
      const stream = await fetch(`${asUrl}${(mint.body as MintBody).viewer_path}`, { signal: abort.signal });
      assert.equal(stream.status, 200);

      const rejected = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/interaction`, {
        body: JSON.stringify({ interaction_id: pending.interaction_id, status: "success" }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(rejected.status, 500);
      const timeline = await waitForRunTerminal(asUrl, started.run_id);
      assert.equal(
        timeline.data.some(
          (event) => event.event_type === "run.stream_session_resolved" && event.data?.restore_failed === true
        ),
        true
      );
      assert.equal(
        timeline.data.some((event) => event.event_type === "run.cancel_requested"),
        true
      );
      // DataConnect cancelled the run itself: it is not the owner's Stop, so it must never read "You stopped this sync".
      const cancelled = timeline.data.find((event) => event.event_type === "run.cancelled");
      assert.ok(cancelled);
      assert.equal(cancelled.data?.reason, "system_cancelled");
      assert.equal(cancelled.actor_type, "runtime");
      assert.equal(
        timeline.data.some((event) => event.event_type === "run.completed"),
        false
      );
      abort.abort();
    }
  );
});

test("boot recycles captured and unrestored presentation surfaces before they can be reused", async () => {
  const state = {
    async captureBaseline() {
      /* intentionally empty */
    },
    // biome-ignore lint/suspicious/useAwait: Async callback preserves the dependency contract and rejection timing.
    async listUnrestored() {
      return [
        {
          baseline: { height: 720, rate: 30, width: 1280 },
          browserSessionId: "bs_before_crash",
          capturedAt: "2026-05-12T12:00:00.000Z",
          leaseId: null,
          surfaceId: "surface_dynamic_1",
        },
      ];
    },
    // biome-ignore lint/suspicious/useAwait: Async callback preserves the dependency contract and rejection timing.
    async markRecycled(browserSessionId: string) {
      this.recycled.push(browserSessionId);
    },
    async markRestored() {
      /* intentionally empty */
    },
    recycled: [] as string[],
  };
  const manager = makeLeaseManager();
  const server = await startServer({
    asPort: 0,
    browserSurfaceLeaseManager: manager,
    dbPath: ":memory:",
    presentationScreenStateStore: state,
    quiet: true,
    rsPort: 0,
  });
  try {
    assert.deepEqual(state.recycled, ["bs_before_crash"]);
    const removedSurface = manager.getSurface("surface_dynamic_1");
    assert.equal(removedSurface === null || removedSurface === undefined, true);
  } finally {
    await closeServer(server);
  }
});

test("late success waits for presentation restore after the bearer session expires", async () => {
  const gate = makeRestoreGate();
  await withExpiredPresentation(
    { makeCompanion: makeGatedNekoCompanion(gate.stop) },
    async ({ abort, asUrl, pending, started }) => {
      let settled = false;
      const response = fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/interaction`, {
        body: JSON.stringify({ interaction_id: pending.interaction_id, status: "success" }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }).finally(() => {
        settled = true;
      });
      try {
        await waitForCondition(gate.whenStarted, "late success must stop the presentation after bearer expiry");
        assert.equal(settled, false, "late success must wait for presentation restoration");
      } finally {
        gate.release();
        await response;
      }
      const acknowledged = await response;
      assert.equal(acknowledged.status, 202);
      abort.abort();
    }
  );
});

test("late cancelled response waits for presentation restore after the bearer session expires", async () => {
  const gate = makeRestoreGate();
  await withExpiredPresentation(
    { makeCompanion: makeGatedNekoCompanion(gate.stop) },
    async ({ abort, asUrl, pending, started }) => {
      let settled = false;
      const response = fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/interaction`, {
        body: JSON.stringify({ interaction_id: pending.interaction_id, status: "cancelled" }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }).finally(() => {
        settled = true;
      });
      try {
        await waitForCondition(gate.whenStarted, "late cancellation must stop the presentation after bearer expiry");
        assert.equal(settled, false, "late cancellation must wait for presentation restoration");
      } finally {
        gate.release();
        await response;
      }
      const acknowledged = await response;
      assert.equal(acknowledged.status, 202);
      abort.abort();
    }
  );
});

test("interaction timeout waits for presentation restore after the bearer session expires", async () => {
  const gate = makeRestoreGate();
  await withExpiredPresentation(
    {
      makeCompanion: makeGatedNekoCompanion(gate.stop),
      timeoutSeconds: 1,
    },
    async ({ abort, asUrl, started }) => {
      try {
        await waitForCondition(gate.whenStarted, "timeout must stop the presentation after bearer expiry");
        const timeline = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/timeline`);
        assert.equal(
          (timeline.body as TimelineBody).data.some((event) => event.event_type === "run.interaction_completed"),
          false
        );
      } finally {
        gate.release();
      }
      await waitForRunTerminal(asUrl, started.run_id);
      abort.abort();
    }
  );
});

test("bearer expiry is a presentation lifecycle event rather than an auth-record purge", async () => {
  const gate = makeRestoreGate();
  await withExpiredPresentation({ makeCompanion: makeGatedNekoCompanion(gate.stop) }, async ({ abort, timers }) => {
    let settled = false;
    const expiry = timers.runDue().finally(() => {
      settled = true;
    });
    try {
        await waitForCondition(gate.whenStarted, "expiry must enter the same presentation terminalizer");
      assert.equal(settled, false, "expiry must await presentation restoration");
    } finally {
      gate.release();
    }
    await expiry;
    abort.abort();
  });
});

test("restore failure after bearer expiry cancels instead of resuming on presentation geometry", async () => {
  await withExpiredPresentation(
    {
      makeCompanion: ({ browser_session_id }) => ({
        async ackFrame() {
          /* intentionally empty */
        },
        backend: "neko",
        browser_session_id,
        async dispatch() {
          /* intentionally empty */
        },
        getNekoProxyTarget() {
          return { origin: "http://127.0.0.1:9" };
        },
        onEvent() {
          return () => {
            /* intentionally empty */
          };
        },
        onFrame() {
          return () => {
            /* intentionally empty */
          };
        },
        async start() {
          /* intentionally empty */
        },
        // biome-ignore lint/suspicious/useAwait: Async callback preserves the dependency contract and rejection timing.
        async stop() {
          const err: Error & { code?: string } = new Error("restore rejected");
          err.code = "neko_screen_restore_failed";
          throw err;
        },
      }),
    },
    async ({ abort, asUrl, pending, started }) => {
      const rejected = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/interaction`, {
        body: JSON.stringify({ interaction_id: pending.interaction_id, status: "success" }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(rejected.status, 500);
      const timeline = await waitForRunTerminal(asUrl, started.run_id);
      assert.equal(
        timeline.data.some(
          (event) => event.event_type === "run.stream_session_resolved" && event.data?.restore_failed === true
        ),
        true
      );
      assert.equal(
        timeline.data.some((event) => event.event_type === "run.cancel_requested"),
        true
      );
      // DataConnect cancelled the run itself: it is not the owner's Stop, so it must never read "You stopped this sync".
      const cancelled = timeline.data.find((event) => event.event_type === "run.cancelled");
      assert.ok(cancelled);
      assert.equal(cancelled.data?.reason, "system_cancelled");
      assert.equal(cancelled.actor_type, "runtime");
      assert.equal(
        timeline.data.some((event) => event.event_type === "run.completed"),
        false
      );
      abort.abort();
    }
  );
});

test("POST cancel waits for presentation restore after the bearer session expires", async () => {
  const gate = makeRestoreGate();
  await withExpiredPresentation(
    { makeCompanion: makeGatedNekoCompanion(gate.stop) },
    async ({ abort, asUrl, started }) => {
      // biome-ignore lint/suspicious/noEvolvingTypes: Accumulator evolves through deliberately heterogeneous fixture data.
      // biome-ignore lint/suspicious/noImplicitAnyLet: Fixture accumulator is intentionally inferred from runtime test data.
      let cancellation;
      let settled = false;
      try {
        cancellation = fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/cancel`, {
          method: "POST",
        }).finally(() => {
          settled = true;
        });
        await waitForCondition(gate.whenStarted, "run cancellation must stop the presentation after bearer expiry");
        assert.equal(settled, false, "POST cancel must await presentation restoration");
      } finally {
        gate.release();
      }
      const acknowledged = await cancellation;
      assert.equal(acknowledged.status, 202);
      // The owner pressed Stop: this one is the owner's, so the system reason is not used for it.
      const timeline = await waitForRunTerminal(asUrl, started.run_id);
      const cancelled = timeline.data.find((event) => event.event_type === "run.cancelled");
      assert.ok(cancelled);
      assert.equal(cancelled.data?.reason, "owner_cancelled");
      assert.equal(cancelled.actor_type, "owner");
      abort.abort();
    }
  );
});

// Every way an owner session can end other than "sign out on this browser" must
// close the connections it already has open: a tab left open on a shared computer
// keeps live control of the connector browser until the session is gone.
const SESSION_END_METHODS = [
  "sign out this device",
  "sign out other devices",
  "sign out everywhere",
  "password change or recovery",
  "expiry",
] as const;

for (const method of SESSION_END_METHODS) {
  test(`${method} closes the stream, n.eko websocket and HTTP proxy the session had open`, async () => {
    const password = "stream-owner-test-password";
    const heldSockets = new Set<import("node:stream").Duplex>();
    let upgradeSeen: () => void = () => undefined;
    const upgraded = new Promise<void>((resolve) => {
      upgradeSeen = resolve;
    });
    const state = { nekoLogouts: [] as string[], upstreamSocketEnded: false, websocketClosed: false, sseEnded: false };
    let nekoSessionEnded: () => void = () => undefined;
    const sessionEnded = new Promise<void>((resolve) => {
      nekoSessionEnded = resolve;
    });
    const upstream = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/neko/api/logout") {
        state.nekoLogouts.push(String(req.headers.authorization));
        res.writeHead(204);
        res.end();
        nekoSessionEnded();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": open\n\n");
    });
    upstream.on("upgrade", (_req, socket) => {
      heldSockets.add(socket);
      socket.once("end", () => {
        state.upstreamSocketEnded = true;
        socket.end();
      });
      socket.resume();
      upgradeSeen();
      socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as import("node:net").AddressInfo).port;
    const store = getOwnerSessionStore();
    const originalReadSession = store.readSession;
    // Every session read is counted: an open stream rechecks its session by reading the store, so the count says
    // how many rechecks have run.
    let sessionReads = 0;
    const countedReadSession: typeof originalReadSession = async (idHash, nowSeconds) => {
      sessionReads += 1;
      return await originalReadSession.call(store, idHash, nowSeconds);
    };
    store.readSession = countedReadSession;
    // Whatever is still open when the test ends (it fails before the fix) must not hold the server open.
    const openConnections: Array<() => void> = [];
    try {
      await withHarness(
        {
          isNekoProxyTargetApproved: () => true,
          makeCompanion: makeMockNekoCompanion(`http://127.0.0.1:${upstreamPort}`),
          ownerAuthPassword: password,
          streamingOwnerSessionRecheckMs: 50,
        },
        async ({ asUrl, spotifyManifest }) => {
          // "computer" has the stream open; "phone" is the person's other sign-in; "spare" is a third one.
          const computer = await ownerSessionCookie(asUrl, password);
          const phone = await ownerSessionCookie(asUrl, password);
          const spare = await ownerSessionCookie(asUrl, password);
          const jsonPost = (url: string, cookie: string) =>
            fetch(url, { headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: cookie }, method: "POST" });
          const currentSessionId = async (cookie: string): Promise<string> => {
            const list = await fetchJson(`${asUrl}/owner/sessions`, { headers: { Accept: "application/json", Cookie: cookie } });
            const current = (list.body as { sessions: Array<{ current: boolean; id: string }> }).sessions.find((row) => row.current);
            assert.ok(current, "the signed-in session is listed");
            return current.id;
          };
          const started = await startRun(asUrl, spotifyManifest.connector_id, computer);
          const pending = await waitForPendingInteraction(asUrl, started.run_id, 5000, computer);
          try {
            const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
              body: JSON.stringify({ interaction_id: pending.interaction_id }),
              headers: { "Content-Type": "application/json", Cookie: computer },
              method: "POST",
            });
            assert.equal(mint.status, 201, JSON.stringify(mint.body));
            const mintBody = mint.body as MintBody;
            const token = encodeURIComponent(mintBody.token ?? "");

            // Open all three transports on the computer's session.
            const attached = await fetch(`${asUrl}${mintBody.viewer_path}`, { headers: { Cookie: computer } });
            assert.equal(attached.status, 200);
            const sseReader = attached.body?.getReader();
            assert.ok(sseReader);
            openConnections.push(() => void sseReader.cancel().catch(() => undefined));
            void (async () => {
              for (;;) {
                const result = await sseReader.read().catch(() => ({ done: true }));
                if (result.done) {
                  state.sseEnded = true;
                  return;
                }
              }
            })();
            const entry = await fetch(`${asUrl}/_ref/run-interaction-streams/${token}/neko/session`, {
              headers: { Cookie: computer },
            });
            assert.equal(entry.status, 200);
            const cookie = `${(entry.headers.get("set-cookie") ?? "").split(";", 1)[0]}; ${computer}`;
            const target = new URL("/neko/socket?token=neko-session-token", asUrl);
            await new Promise<void>((resolve, reject) => {
              const request = http.request({
                headers: { Connection: "Upgrade", Cookie: cookie, Upgrade: "websocket" },
                host: target.hostname,
                path: `${target.pathname}${target.search}`,
                port: target.port,
              });
              request.once("upgrade", (_response, socket: import("node:stream").Duplex) => {
                openConnections.push(() => socket.destroy());
                socket.once("close", () => {
                  state.websocketClosed = true;
                });
                socket.resume();
                resolve();
              });
              request.once("response", () => reject(new Error("n.eko websocket upgrade was refused for its own owner")));
              request.once("error", reject);
              request.end();
            });
            const proxied = await fetch(`${asUrl}/neko/stream`, { headers: { Cookie: cookie } });
            assert.equal(proxied.status, 200);
            const proxyReader = proxied.body?.getReader();
            assert.ok(proxyReader);
            openConnections.push(() => void proxyReader.cancel().catch(() => undefined));
            await proxyReader.read();
            let httpEnded = false;
            void proxyReader.read().then(
              ({ done }) => {
                if (done) httpEnded = true;
              },
              () => {
                httpEnded = true;
              }
            );
            await waitForCondition(upgraded, "upstream websocket upgrade");
            const anyEnded = () => state.sseEnded || state.websocketClosed || state.upstreamSocketEnded || httpEnded;

            // Control: ending a different session of the same person leaves this stream alone.
            const spareId = await currentSessionId(spare);
            assert.equal((await jsonPost(`${asUrl}/owner/sessions/${spareId}/revoke`, phone)).status, 204);
            const readsAfterRevoke = sessionReads;
            await waitUntilTrue(
              () => sessionReads >= readsAfterRevoke + 6,
              Date.now() + 3_000,
              "the open streams recheck their session while another session is gone"
            );
            assert.equal(anyEnded(), false, "ending another session must not close this person's open stream");
            assert.deepEqual(state.nekoLogouts, []);

            // End the computer's session.
            if (method === "sign out this device") {
              const computerId = await currentSessionId(computer);
              assert.equal((await jsonPost(`${asUrl}/owner/sessions/${computerId}/revoke`, phone)).status, 204);
            } else if (method === "sign out other devices") {
              assert.equal((await jsonPost(`${asUrl}/owner/sessions/revoke-others`, phone)).status, 204);
            } else if (method === "sign out everywhere") {
              assert.equal((await jsonPost(`${asUrl}/owner/sessions/revoke-all`, phone)).status, 204);
            } else if (method === "password change or recovery") {
              // The recovery and password-change reset revokes every session of the owner in the store.
              await store.revokeAllSessions(OWNER_AUTH_DEFAULT_SUBJECT_ID, Math.floor(Date.now() / 1000));
            } else {
              // The store reports this one session as past its expiry; every other session keeps its real time.
              const computerHash = createHash("sha256")
                .update(computer.slice("pdpp_owner_session=".length))
                .digest("base64url");
              store.readSession = async (idHash, nowSeconds) =>
                countedReadSession.call(store, idHash, idHash === computerHash ? nowSeconds + 400 * 86_400 : nowSeconds);
            }

            const deadline = Date.now() + 3_000;
            await waitUntilTrue(() => state.sseEnded, deadline, `stream attach close after ${method}`);
            await waitUntilTrue(() => state.websocketClosed, deadline, `n.eko websocket close after ${method}`);
            await waitUntilTrue(() => state.upstreamSocketEnded, deadline, `upstream n.eko socket close after ${method}`);
            await waitUntilTrue(() => httpEnded, deadline, `n.eko HTTP proxy close after ${method}`);
            await readBeforeDeadline(sessionEnded, deadline, `n.eko session end after ${method}`);
            assert.deepEqual(state.nekoLogouts, ["Bearer neko-session-token"]);
          } finally {
            store.readSession = originalReadSession;
            for (const close of openConnections) close();
            for (const socket of heldSockets) socket.destroy();
            upstream.closeAllConnections();
            const fresh = await ownerSessionCookie(asUrl, password);
            await cancelRun(asUrl, started.run_id, pending.interaction_id, fresh).catch(() => undefined);
          }
        }
      );
    } finally {
      store.readSession = originalReadSession;
      for (const socket of heldSockets) socket.destroy();
      await new Promise((resolve) => upstream.close(resolve));
    }
  });
}

test("a stream attach the browser drops while its owner check is running leaves no recheck behind", async () => {
  const password = "stream-owner-test-password";
  const store = getOwnerSessionStore();
  const originalReadSession = store.readSession;
  let reads = 0;
  store.readSession = async (idHash, nowSeconds) => {
    reads += 1;
    return await originalReadSession.call(store, idHash, nowSeconds);
  };
  const hold = holdNextOwnerSessionRead();
  try {
    await withHarness(
      { ownerAuthPassword: password, streamingOwnerSessionRecheckMs: 20 },
      async ({ asUrl, spotifyManifest }) => {
        const personA = await ownerSessionCookie(asUrl, password);
        const started = await startRun(asUrl, spotifyManifest.connector_id, personA);
        const pending = await waitForPendingInteraction(asUrl, started.run_id, 5000, personA);
        try {
          const mint = await fetchJson(`${asUrl}/_ref/runs/${encodeURIComponent(started.run_id)}/run-interaction-stream`, {
            body: JSON.stringify({ interaction_id: pending.interaction_id }),
            headers: { "Content-Type": "application/json", Cookie: personA },
            method: "POST",
          });
          assert.equal(mint.status, 201, JSON.stringify(mint.body));
          const mintBody = mint.body as MintBody;

          // The attach passes its owner-session read, then the browser hangs up before the request acts on it.
          hold.arm();
          const abort = new AbortController();
          const attach = fetch(`${asUrl}${mintBody.viewer_path}`, { headers: { Cookie: personA }, signal: abort.signal }).catch(
            () => undefined
          );
          await waitForCondition(hold.hasRead, "stream attach reached its owner-session read");
          abort.abort();
          await attach;
          // Let the server see the hang-up before the held read finishes: a few turns of its event loop.
          for (let turn = 0; turn < 50; turn += 1) {
            // biome-ignore lint/performance/noAwaitInLoops: Each turn must complete before the next.
            await new Promise((resolve) => setImmediate(resolve));
          }
          hold.release();
          // Several recheck intervals pass (a recheck would read the store every 20 ms). Reads that were already
          // running finish first, so measure from a settled count.
          await waitUntilTrue(() => hold.settled(), Date.now() + 3_000, "the held owner-session read finishes");
          const settled = reads;
          await assert.rejects(
            waitUntilTrue(() => reads > settled, Date.now() + 300, "an owner-session read after the connection is gone"),
            /did not happen before its deadline/u,
            "no owner-session reads continue after the connection is gone"
          );
        } finally {
          hold.release();
          const fresh = await ownerSessionCookie(asUrl, password);
          await cancelRun(asUrl, started.run_id, pending.interaction_id, fresh).catch(() => undefined);
        }
      }
    );
  } finally {
    hold.restore();
    store.readSession = originalReadSession;
  }
});

async function waitUntilTrue(check: () => boolean, deadline: number, message: string): Promise<void> {
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(`${message} did not happen before its deadline`);
    // biome-ignore lint/performance/noAwaitInLoops: Polling must wait between checks.
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
