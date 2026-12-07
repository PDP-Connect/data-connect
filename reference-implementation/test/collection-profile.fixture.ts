// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cursorAuditFact } from "../runtime/cursor-audit-fact.ts";
import type { RuntimeRunConnectorOptions, RuntimeRunConnectorResult } from "../runtime/index.ts";
import { runConnector } from "./helpers/run-bundled-connector.ts";
import { canonicalConnectorKey } from "../server/connector-key.ts";
import { startServer } from "../server/index.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { admitOwnerRunConnection, createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";

type TestServer = Awaited<ReturnType<typeof startServer>>;

// A setup assertion can fail before a subtest reaches its own `try/finally`
// (for example, a registration response can be rejected before the connector
// fixture is created). Keep every successfully-bound pair available to the
// suite's finalizer so an early failure cannot leave AS/RS listeners
// referenced after the test has reported its result.
const trackedTestServers = new Set<TestServer>();

/** startServer for the one person the fixtures' owner tokens and connections belong to. */
export function startOwnedServer(opts: Parameters<typeof startServer>[0] = {}) {
  return startServer({ ownerAuthSubjectId: DEFAULT_TEST_OWNER_SUBJECT_ID, ...opts });
}

export async function startTestServer(opts: Parameters<typeof startServer>[0] = {}): Promise<TestServer> {
  const server = await startServer({
    ownerAuthSubjectId: DEFAULT_TEST_OWNER_SUBJECT_ID,
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    ...opts,
  });
  trackedTestServers.add(server);
  return server;
}

// `runtime/index.ts` predates its own JS->TS migration and is deliberately
// narrower than the real runtime/index.ts in three ways this suite exercises:
//   - `exit_code` is set on every terminal outcome (see the `exit_code: code`
//     assignments throughout runtime/index.ts) but omitted from
//     RuntimeRunConnectorResult.
//   - `known_gaps` entries are really `buildKnownGap()`'s output
//     (runtime/connector-gap-bounding.ts), a `Record<string, unknown>` with
//     `kind`/`reason`/`recovery_hint`/`message`/`diagnostics` fields — not the
//     `{gap_id, status, stream}` shape the ambient declaration guesses at.
//   - `onInteraction: null` is a genuinely supported "explicitly disabled"
//     value (see `typeof onInteraction === 'function'` guards in
//     runtime/index.ts) though the declared type is function-only.
// Extending locally (rather than casting each access away) keeps every other
// field's real typing intact.
interface KnownGapRecoveryHint {
  readonly action?: string | null;
  readonly retryable?: boolean | null;
}

export interface KnownGap {
  readonly diagnostics?: { considered?: number | null; [key: string]: unknown } | null;
  readonly kind: string;
  readonly message?: string | null;
  readonly reason?: string | null;
  readonly recovery_hint?: KnownGapRecoveryHint | null;
  readonly severity?: string | null;
  readonly stream?: string | null;
}

type CollectionProfileRunOptions = Omit<RuntimeRunConnectorOptions, "onInteraction"> & {
  onInteraction?: RuntimeRunConnectorOptions["onInteraction"] | null;
};

type CollectionProfileRunResult = Omit<RuntimeRunConnectorResult, "known_gaps"> & {
  exit_code?: number | null;
  known_gaps?: readonly KnownGap[] | null;
};

/**
 * Admission fixture for `runConnector`'s required `admitRunConnection`
 * callback. Mirrors the EXACT production wiring in `server/index.ts`
 * (`createController({ admitRunConnection: ... })`): calls the real
 * `admitOwnerRunConnection` against a request-scoped connector-instance
 * store, which both validates an explicit claim against a genuinely
 * registered row AND materializes the caller's default-account row when no
 * explicit instance was claimed. A naive id-echoing double is NOT enough
 * here — this suite's runs actually ingest through the real RS/`_ref`
 * routes, which look the instance id up in `connector_instances` and 404
 * with `connector_instance_not_found` for any id that was never actually
 * materialized in the store.
 */
// Real ingest (`resolveOwnerConnectorNamespace` in server/index.ts, called from
// server/routes/rs-mutation.ts on every `POST /v1/ingest/...`) resolves the
// acting owner subject from the REQUEST'S bearer token
// (`getOwnerTokenSubjectId(req)` -> `req.tokenInfo?.subject_id`), which is
// wholly independent of `runConnector`'s own `ownerSubjectId` option (always
// null in this suite) or the controller-layer server config default. This
// file's shared `setupConnector()` helper mints every owner token for subject
// `'test_user'`, so admission must materialize/resolve the SAME subject or a
// run that actually ingests through the real RS 403s with
// `connector_instance_owner_mismatch`. Tests that mint their own token for a
// different subject (e.g. the dashboard-visibility test using 'owner_local')
// pass their own `admitRunConnection` override to `runTestConnector`.
export const DEFAULT_TEST_OWNER_SUBJECT_ID = "test_user";

export function fakeAdmitRunConnection(
  ownerSubjectIdDefault = DEFAULT_TEST_OWNER_SUBJECT_ID
): (input: {
  connectorId: string;
  connectorInstanceId: string | null;
  ownerSubjectId: string | null;
}) => Promise<{ connectorId: string; connectorInstanceId: string; ownerSubjectId: string }> {
  return async ({ connectorId, connectorInstanceId, ownerSubjectId: requestedOwnerSubjectId }) => {
    const ownerSubjectId = requestedOwnerSubjectId || ownerSubjectIdDefault;
    const namespace = await admitOwnerRunConnection({
      connectorId,
      connectorInstanceId,
      connectorInstanceStore: createRequestConnectorInstanceStore(),
      ownerSubjectId,
    });
    return { connectorId: namespace.connectorId, connectorInstanceId: namespace.connectorInstanceId, ownerSubjectId };
  };
}

export async function runTestConnector(opts: CollectionProfileRunOptions): Promise<CollectionProfileRunResult> {
  const optsWithAdmission: CollectionProfileRunOptions = {
    ...opts,
    admitRunConnection: opts.admitRunConnection ?? fakeAdmitRunConnection(),
  };
  return (await runConnector(optsWithAdmission as RuntimeRunConnectorOptions)) as CollectionProfileRunResult;
}

// The `err` thrown by a rejected `runTestConnector()` call is a plain `Error`
// (or `ProtocolViolation extends Error`) with ad-hoc properties bolted on
// at the throw site (e.g. `err.failure_reason = failureReason;` in
// runtime/index.ts) — untyped by construction, same as the KnownGap shape.
export interface RuntimeRunConnectorError extends Error {
  readonly checkpoint_summary?: Record<string, unknown> | null;
  readonly connector_error?: { message?: string; code?: string; retryable?: boolean | null } | null;
  readonly failure_reason?: string;
  readonly run_id?: string | null;
  readonly terminal_reason?: string | null;
  readonly trace_id?: string | null;
}

export function asRuntimeError(err: unknown): RuntimeRunConnectorError {
  assert.ok(err instanceof Error, "runConnector rejection must be an Error");
  return err as RuntimeRunConnectorError;
}

// `run_id` is `string | null` on both RuntimeRunConnectorResult and the
// ad-hoc RuntimeRunConnectorError, but every call site here fetches the
// run's own timeline right after starting/rejecting it — a real invariant
// that the id is present by then, not a loosened type.
export function requireRunId(source: { run_id?: string | null } | undefined): string {
  assert.ok(source?.run_id, "expected run_id to be present for timeline lookup");
  return source.run_id;
}

// `checkpoint_summary` is `Record<string, unknown> | null` on both
// RuntimeRunConnectorResult and RuntimeRunConnectorError, but every run this
// suite drives reaches a terminal outcome and buildCheckpointSummary() (see
// runtime/index.ts) is unconditionally called on every terminal path — the
// null case models a run that never reached ANY terminal state, which none
// of these tests exercise.
interface CheckpointSummary {
  readonly buffered_records_dropped?: number;
  readonly commit_status?: string;
  readonly mode?: string;
  readonly records_flushed?: number;
  readonly state_streams_committed?: number;
  readonly state_streams_staged?: number;
  readonly [key: string]: unknown;
}

export function checkpointSummaryOf(source: { checkpoint_summary?: Record<string, unknown> | null }): CheckpointSummary {
  assert.ok(source.checkpoint_summary, "expected checkpoint_summary to be present on a terminal run outcome");
  return source.checkpoint_summary;
}

// A JSON value one level deep — connector-authored diagnostics/known_gap/
// cursor/collection_facts payloads carried in an event's `data` are
// arbitrary nested JSON that each test's own connector fixture defines, so
// there is no shared contract to hand-model (unlike KnownGap/
// CheckpointSummary, which mirror a real runtime-owned shape). `JsonRecord`
// keys resolve to `JsonValue`, which itself narrows one level further via
// `asRecord`/`asArray`, so a chain like `.diagnostics.artifact.candidates[0]`
// narrows step by step instead of casting straight to `any`.
type JsonValue = string | number | boolean | null | undefined | JsonRecord | readonly JsonValue[];

interface JsonRecord {
  readonly [key: string]: JsonValue;
}

export function asRecord(value: unknown): JsonRecord {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), "expected an object payload");
  return value as JsonRecord;
}

/** Expected `stream:digest` key for a staged/advanced event carrying `{ cursor }`. */
export function cursorEventKey(stream: string, cursor: string): string {
  return `${stream}:${cursorAuditFact({ cursor }).cursor_sha256}`;
}

/** Actual `stream:digest` key; also proves the full cursor is no longer embedded. */
export function eventCursorKey(event: { stream_id?: string | null; data: Record<string, unknown> }): string {
  assert.equal("cursor" in event.data, false, "checkpoint event must not embed the full cursor");
  return `${event.stream_id}:${event.data.cursor_sha256}`;
}

export function asArray(value: unknown): readonly JsonValue[] {
  assert.ok(Array.isArray(value), "expected an array payload");
  return value;
}

// A terminal timeline event's `data.known_gaps` is the same
// buildKnownGapsForTerminal()/buildKnownGap() output as
// RuntimeRunConnectorResult.known_gaps (see the KnownGap interface above) —
// it round-trips through the spine wire format unchanged. Casting straight
// from the raw `unknown` array element (not through the narrower JsonRecord,
// whose index signature doesn't overlap with KnownGap's typed optional
// fields) is a single legitimate `as`, not a double cast.
export function toKnownGap(value: unknown): KnownGap {
  assert.ok(value && typeof value === "object", "expected a known_gap object");
  return value as KnownGap;
}

export function knownGapsOf(event: TimelineEvent): readonly KnownGap[] {
  return asArray(event.data.known_gaps).map(toKnownGap);
}

// Timeline/event page envelope — mirrors RefSpineEventsPageEnvelope
// (operations/ref-spine-events-page/index.ts), whose `data` is intentionally
// `readonly Record<string, unknown>[]` since spine events are heterogeneous.
// `TimelineEvent` narrows only the two fields every call site in these tests
// reads (`event_type`, `data`); each test narrows further per its own event.
// `data` is required (not optional) — every runtime event this suite emits
// carries one (see the `event_type: '...'` sites in runtime/index.ts, each
// paired with a `data: {...}` sibling field), and every one of the ~400 call
// sites here reads `.data.field` unconditionally once the event is found.
// `stream_id`/`status`/etc. are genuine top-level sibling fields on some
// event kinds (see the `stream_id: stream, data: {...}` shape emitted
// throughout runtime/index.ts) — the catch-all index signature covers those
// without hand-modeling every event kind's own field set.
export interface TimelineEvent {
  readonly data: Record<string, unknown> & { [key: string]: unknown };
  readonly event_type: string;
  readonly [key: string]: unknown;
}

export interface TimelineBody {
  readonly data?: readonly TimelineEvent[];
  readonly [key: string]: unknown;
}

interface JsonResponse<T> {
  readonly body: T;
  readonly status: number;
}

// Every JSON body this suite reads narrows to one of a handful of shapes
// (PAR/consent/token/device envelopes, the run timeline page, or the
// connector-detail projection) — modeled here once rather than per call
// site. `[key: string]: unknown` keeps the door open for fields individual
// tests read that aren't part of the shared contract.
interface GenericJsonBody {
  readonly access_token?: string;
  readonly connection_health?: Record<string, unknown> | null;
  readonly connection_resolution?: string;
  readonly device_code?: string;
  readonly grant_id?: string;
  readonly records?: readonly Record<string, unknown>[];
  readonly request_uri?: string;
  readonly state?: Record<string, unknown> | null;
  readonly user_code?: string;
  readonly [key: string]: unknown;
}

// RS record-listing page (`GET /v1/streams/:stream/records`). `data` carries
// the connector-authored record body — heterogeneous by design (each stream
// declares its own schema), so `record.data` narrows only to
// `Record<string, unknown>`, same as TimelineEvent.data.
interface RsRecord {
  readonly data: Record<string, unknown>;
  readonly [key: string]: unknown;
}

export interface RsRecordsPage {
  readonly data?: readonly RsRecord[];
  readonly records?: readonly RsRecord[];
  readonly [key: string]: unknown;
}

export async function fetchRecords(
  rsPort: number,
  connectorId: string,
  ownerToken: string,
  extraQuery = "",
  stream = "items"
): Promise<readonly RsRecord[]> {
  const resp = await fetch(
    `http://localhost:${rsPort}/v1/streams/${stream}/records?connector_id=${encodeURIComponent(connectorId)}${extraQuery}`,
    { headers: { Authorization: `Bearer ${ownerToken}` } }
  );
  const body = (await resp.json()) as RsRecordsPage;
  return body.data || body.records || [];
}

// `http.createServer(...).address()` is `string | net.AddressInfo | null` —
// `null` only before `listen()` resolves and `string` only for a Unix
// socket path, neither of which this suite's `listen(0, ...)` usage
// produces (always a TCP ephemeral port).
export function serverPort(server: { address: () => { port: number } | string | null }): number {
  const address = server.address();
  assert.ok(address && typeof address === "object", "expected an AddressInfo from a TCP listener");
  return address.port;
}

interface CloseableHttpServer {
  close: (cb: (err?: Error) => void) => void;
  closeAllConnections?: () => void;
}

export async function closeServer(server: TestServer) {
  trackedTestServers.delete(server);
  // Force-close keep-alive connections to prevent hanging.
  // Clear fallback timers when close callbacks win so the harness does not
  // retain stray timer handles after an otherwise clean shutdown.
  //
  // `server.asServer`/`rsServer` are plain `http.Server` instances at runtime
  // (server/index.js calls a minimal app's own `.listen()`, no http2 anywhere
  // in this codebase) — checkJs's structural inference over that untyped call
  // guesses an unrelated overload (Http2SecureServer) that happens to omit
  // closeAllConnections. CloseableHttpServer models the real runtime shape.
  (server.asServer as CloseableHttpServer).closeAllConnections?.();
  (server.rsServer as CloseableHttpServer).closeAllConnections?.();

  const closeWithTimeout = (srv: CloseableHttpServer) =>
    new Promise<void>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        resolve();
      }, 2000);

      srv.close(() => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve();
      });
    });

  await Promise.allSettled([closeWithTimeout(server.asServer), closeWithTimeout(server.rsServer)]);
}

export async function closeHttpServer(server: CloseableHttpServer) {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

/**
 * Create a minimal test connector that emits specified messages.
 * Returns the path to the connector script.
 */
export function createTestConnector(messages: readonly Record<string, unknown>[]) {
  const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-connector-"));
  const connectorPath = join(tmpDir, "connector.mjs");

  const script = `
import { createInterface } from 'readline';

const rl = createInterface({ input: process.stdin });

rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START') {
    const messages = ${JSON.stringify(messages)};
    const doneMessage = [...messages].reverse().find((message) => message.type === 'DONE') || null;
    const exitCode = !doneMessage
      ? 0
      : (doneMessage.status === 'succeeded' ? 0 : 1);
    for (const m of messages) {
      process.stdout.write(JSON.stringify(m) + '\\n');
    }
    // Exit after emitting all messages
    rl.close();
    process.exit(exitCode);
  }
});
`;

  writeFileSync(connectorPath, script, "utf-8");
  return { cleanup: () => rmSync(tmpDir, { force: true, recursive: true }), connectorPath };
}

export function createStartCaptureConnector(capturePath: string) {
  const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-start-capture-"));
  const connectorPath = join(tmpDir, "connector.mjs");

  const script = `
import { createInterface } from 'readline';
import { writeFileSync } from 'node:fs';

const rl = createInterface({ input: process.stdin, terminal: false });

rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START') {
    writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(msg, null, 2));
    process.stdout.write(JSON.stringify({ type: 'DONE', status: 'succeeded', records_emitted: 0 }) + '\\n');
    rl.close();
    process.exit(0);
  }
});
`;

  writeFileSync(connectorPath, script, "utf-8");
  return { cleanup: () => rmSync(tmpDir, { force: true, recursive: true }), connectorPath };
}

// Manifests vary per test (stream count, per-stream fields like
// consent_time_field/state_stream), so this is intentionally loose — only
// `connector_id` is load-bearing for setupConnector()'s own body.
interface ConnectorManifest {
  readonly connector_id: string;
  readonly [key: string]: unknown;
}

export const MINIMAL_MANIFEST = {
  connector_id: "test",
  display_name: "Test Connector",
  protocol_version: "0.1.0",
  streams: [
    {
      name: "items",
      primary_key: ["id"],
      schema: { properties: { id: { type: "string" }, value: { type: "string" } }, required: ["id"], type: "object" },
      semantics: "append_only",
    },
  ],
  version: "1.0.0",
};

// Section 3.4: an INTERACTION.kind must be declared in capabilities.human_interaction.
// Tests that emit INTERACTION use this manifest. Undeclared-kind refusal uses MINIMAL_MANIFEST.
export const HUMAN_INTERACTION_MANIFEST = {
  ...MINIMAL_MANIFEST,
  capabilities: { human_interaction: ["credentials", "otp", "manual_action"] },
};

export function buildMultiStreamManifest(connectorId = "test-multi-stream") {
  return {
    ...MINIMAL_MANIFEST,
    connector_id: connectorId,
    streams: [
      ...MINIMAL_MANIFEST.streams,
      {
        name: "other_items",
        primary_key: ["id"],
        schema: {
          properties: {
            id: { type: "string" },
            value: { type: "string" },
          },
          required: ["id"],
          type: "object",
        },
        semantics: "append_only",
      },
    ],
  };
}

// ── Helpers ──

export async function fetchJson<T = GenericJsonBody>(url: string, opts: RequestInit = {}): Promise<JsonResponse<T>> {
  const resp = await fetch(url, opts);
  const body = (await resp.json()) as T;
  return { body, status: resp.status };
}

function testSourceIdForConnector(connectorId: string): string {
  return `https://sources.example/${encodeURIComponent(connectorId)}`;
}

export function withTestSourceDeclaration(manifest: ConnectorManifest): ConnectorManifest {
  const declared = asRecord(
    withFixtureSourceDeclaration(
      {
        ...manifest,
        streams: asArray(manifest.streams).map((stream) => ({
          ...asRecord(stream),
          selection: { fields: true, resources: true },
        })),
      },
      {
        sourceId: testSourceIdForConnector(manifest.connector_id),
      }
    )
  );
  return {
    ...manifest,
    source_declaration: {
      ...asRecord(declared.source_declaration),
      declaration_version: `collection-profile-test:${manifest.connector_id}:${manifest.version}`,
      publisher: { id: "https://sources.example/publishers/collection-profile-tests" },
    },
  };
}

export async function setupConnector(_server: TestServer, asPort: number, manifest: ConnectorManifest = MINIMAL_MANIFEST) {
  const asUrl = `http://localhost:${asPort}`;
  const registeredManifest = withTestSourceDeclaration(manifest);

  // Register connector manifest
  const registration = await fetchJson(`${asUrl}/connectors`, {
    body: JSON.stringify(registeredManifest),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.ok(
    [200, 201].includes(registration.status),
    `connector registration failed: ${JSON.stringify(registration.body)}`
  );

  const connectorId = canonicalConnectorKey(manifest.connector_id) ?? manifest.connector_id;
  const now = new Date().toISOString();
  await createSqliteConnectorInstanceStore().upsert({
    connectorId,
    connectorInstanceId: `cin_collection_${connectorId}`,
    createdAt: now,
    displayName: `${manifest.connector_id} test account`,
    ownerSubjectId: DEFAULT_TEST_OWNER_SUBJECT_ID,
    sourceBinding: { fixture: "collection-profile" },
    sourceBindingKey: "collection-profile",
    sourceKind: "account",
    status: "active",
    updatedAt: now,
  });

  const ownerToken = await issueOwnerToken(asUrl, DEFAULT_TEST_OWNER_SUBJECT_ID);

  return { connectorId: manifest.connector_id, ownerToken, sourceId: testSourceIdForConnector(manifest.connector_id) };
}

export async function issueOwnerToken(asUrl: string, subjectId = "owner_local"): Promise<string> {
  const clientId = "cli_longview";
  const { body: device } = await fetchJson(`${asUrl}/oauth/device_authorization`, {
    body: new URLSearchParams({ client_id: clientId }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  assert.ok(device.user_code, "expected user_code from device authorization");
  assert.ok(device.device_code, "expected device_code from device authorization");

  const approveResp = await fetch(`${asUrl}/device/approve`, {
    body: new URLSearchParams({
      subject_id: subjectId,
      user_code: device.user_code,
    }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  assert.equal(approveResp.status, 200);

  const { body: tokenBody } = await fetchJson(`${asUrl}/oauth/token`, {
    body: new URLSearchParams({
      client_id: clientId,
      device_code: device.device_code,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });

  assert.ok(tokenBody.access_token, "expected access_token from token exchange");
  return tokenBody.access_token;
}

export async function closeTrackedTestServers() {
  await Promise.allSettled([...trackedTestServers].map((server) => closeServer(server)));
}
