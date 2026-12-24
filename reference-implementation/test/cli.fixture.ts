// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runConnector } from "./helpers/run-bundled-connector.ts";
import { main as runCliMain } from "../cli/index.ts";
import { registerConnector } from "../server/auth.ts";
import { canonicalConnectorKey } from "../server/connector-key.ts";
import { getDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { ingestRecord } from "../server/records.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { admitOwnerRunConnection, makeDefaultAccountConnectorInstanceId } from "../server/stores/connector-instance-store.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { TEST_INTROSPECTION_SERVER_OPTS, TEST_RS_INTROSPECTION_CREDENTIALS } from "./helpers/introspection-test-credentials.ts";

export type RuntimeConnectorManifest = NonNullable<Parameters<typeof runConnector>[0]["manifest"]>;

export const TOP_LEVEL_REGEX_STREAM_RECENTLY_PLAYED_NOT_IN_GRANT = /Stream 'recently_played' not in grant/;
export const TOP_LEVEL_REGEX_STREAM_SAVED_TRACKS_NOT_IN_GRANT = /Stream 'saved_tracks' not in grant/;

const CLI_GRANT_FIXTURE_OWNER_SUBJECTS = ["cli_owner", "u1", "employee_1"] as const;

export const execFile = promisify(execFileCallback);

export const __dirname = dirname(fileURLToPath(import.meta.url));

export const REFERENCE_IMPL_DIR = join(__dirname, "..");

export const CLI_PATH = join(REFERENCE_IMPL_DIR, "cli/index.ts");

export const TEST_DCR_INITIAL_ACCESS_TOKEN = "pdpp-reference-test-initial-access-token";

export type TestServer = Awaited<ReturnType<typeof startServer>>;

export interface CloseableHttpServer {
  close: (cb: (err?: Error) => void) => void;
  closeAllConnections?: () => void;
}

// Manifest shape varies per fixture file (manifests/spotify.json,
// manifests/northstar-hr.json) — only `connector_id` is load-bearing for
// callers of withHarness/withNativeHarness.
export interface TestManifest {
  readonly connector_id: string;
  readonly name?: string;
  readonly provider_id?: string;
  readonly source_declaration?: {
    readonly protocol_version: string;
    readonly streams: readonly Record<string, unknown>[];
  };
  readonly storage_binding?: { readonly connector_id: string };
  readonly version?: string;
  readonly [key: string]: unknown;
}

interface HarnessContext {
  readonly asUrl: string;
  readonly rsUrl: string;
  readonly spotifyManifest: TestManifest;
}

interface NativeHarnessContext {
  readonly asUrl: string;
  readonly nativeManifest: TestManifest;
  readonly rsUrl: string;
}

interface JsonResponse<T> {
  readonly body: T;
  readonly status: number;
}

// Every JSON body this suite reads narrows to one of a handful of shapes
// (PAR/consent/token/device envelopes, connector/grant/run detail
// projections) — modeled here once rather than per call site.
// `[key: string]: unknown` keeps the door open for fields individual tests
// read that aren't part of the shared contract.
export interface GenericJsonBody {
  readonly access_token?: string;
  readonly connector_id?: string;
  readonly device_code?: string;
  readonly grant_id?: string;
  readonly records?: readonly Record<string, unknown>[];
  readonly request_uri?: string;
  readonly state?: Record<string, unknown> | null;
  readonly user_code?: string;
  readonly [key: string]: unknown;
}

// Spine/audit-trail event — mirrors RefSpineEventsPageEnvelope's `data`
// (operations/ref-spine-events-page/index.ts), which is intentionally
// `Record<string, unknown>` since events are heterogeneous. Only the
// fields this suite reads at the top level are modeled; `data` narrows
// further per event kind via `asRecord()`.
export interface SpineEvent {
  readonly client_id?: string;
  readonly data?: Record<string, unknown>;
  readonly event_type: string;
  readonly object_id?: string;
  readonly object_type?: string;
  readonly request_id?: string;
  readonly stream_id?: string;
  readonly trace_id?: string;
  readonly [key: string]: unknown;
}

// `pdpp <cmd> --format json` stdout — a different envelope shape per
// subcommand (trace/timeline listings carry `data: SpineEvent[]`, others
// carry scalar fields like `active`/`grant_id`). Typing `data` as
// `readonly SpineEvent[]` covers every `(X.json.data || []).find(...)`
// call site in this suite; the catch-all index signature covers the
// remaining ~50 scalar fields individual tests read.
interface CliJsonBody {
  readonly client_id?: string;
  readonly data?: readonly SpineEvent[];
  readonly reference_trace_id?: string;
  readonly request_id?: string;
  readonly [key: string]: unknown;
}

// RS record-listing page (`GET /v1/streams/:stream/records`). `data` carries
// the connector-authored record body — heterogeneous by design.
interface RsRecord {
  readonly data?: Record<string, unknown>;
  readonly id?: string;
  readonly [key: string]: unknown;
}

export interface RsRecordsPage {
  readonly data?: readonly RsRecord[];
  readonly records?: readonly RsRecord[];
  readonly [key: string]: unknown;
}

export function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(value && typeof value === "object", "expected an object payload");
  return value as Record<string, unknown>;
}

// The `err` thrown by a rejected `runConnector()` call is a plain `Error`
// with ad-hoc properties bolted on at the throw site (e.g.
// `err.failure_reason = failureReason;` in runtime/index.ts) — untyped by
// construction, same category as SpineEvent.
export interface RuntimeRunConnectorError extends Error {
  readonly checkpoint_summary?: Record<string, unknown> | null;
  readonly client_id?: string;
  readonly data?: Record<string, unknown>;
  readonly failure_reason?: string;
  readonly object_id?: string;
  readonly object_type?: string;
  readonly run_id?: string | null;
  readonly terminal_reason?: string | null;
}

export function asRuntimeError(err: unknown): RuntimeRunConnectorError {
  assert.ok(err instanceof Error, "runConnector rejection must be an Error");
  return err as RuntimeRunConnectorError;
}

// `run_id` is `string | null` on both RuntimeRunConnectorResult and the
// ad-hoc RuntimeRunConnectorError, but every call site here fetches the
// run's own timeline/detail right after starting/rejecting it — a real
// invariant that the id is present by then, not a loosened type.
export function requireRunId(source: { run_id?: string | null } | undefined): string {
  assert.ok(source?.run_id, "expected run_id to be present for CLI lookup");
  return source.run_id;
}

// Params accepted by startGrantRequest/approveGrant — a subset of the real
// PAR authorization_details shape, loose because individual tests vary
// which optional fields (retention, provider_id vs connector_id, etc.)
// they set.
interface GrantRequestParams {
  readonly access_mode: string;
  readonly client_display?: { readonly name: string };
  readonly client_id: string;
  readonly connector_id?: string;
  readonly provider_id?: string;
  readonly purpose_code: string;
  readonly purpose_description: string;
  readonly retention?: unknown;
  readonly source?: Record<string, unknown>;
  readonly streams: readonly Record<string, unknown>[];
  readonly [key: string]: unknown;
}

// approveGrant()'s return is the real /consent/approve response body — see
// the ConsentStore.approveGrant() return type in server/routes/as-consent.ts
// (`{ grant: { grant_id, ... }, token, package?, package_id? }`). `token`
// is genuinely required on a successful approval.
export interface ApprovedGrant {
  readonly grant: {
    readonly grant_id: string;
    readonly source?: Record<string, unknown>;
    readonly client?: Record<string, unknown>;
    readonly [key: string]: unknown;
  };
  readonly package?: boolean;
  readonly package_id?: string;
  readonly token: string;
  readonly [key: string]: unknown;
}

// Registering the URL-shaped spotify manifest stores the catalog row,
// connector_instances, and records under the canonical connector key
// (Decision 1). The owner read/mutation/state routes canonicalize the
// connector id at the boundary, so error messages and trace source
// descriptors carry this canonical key. Raw-SQL fixtures that target those
// rows by connector_id must also use the canonical key.
const SPOTIFY_CONNECTOR_KEY_RAW = canonicalConnectorKey("https://registry.pdpp.dev/connectors/spotify");
assert.ok(SPOTIFY_CONNECTOR_KEY_RAW, "expected a canonical key for the well-formed spotify registry URL");

export const SPOTIFY_CONNECTOR_KEY = SPOTIFY_CONNECTOR_KEY_RAW;

export async function closeServer(server: TestServer) {
  // Force-close keep-alive connections to prevent hanging.
  // Clear fallback timers when close callbacks win so the harness does not
  // retain stray timer handles after an otherwise clean shutdown.
  //
  // `server.asServer`/`rsServer` are plain `http.Server` instances at runtime
  // (server/index.js calls a minimal app's own `.listen()`, no http2 anywhere
  // in this codebase) — checkJs's structural inference over that untyped call
  // guesses an unrelated overload that happens to omit closeAllConnections.
  // CloseableHttpServer models the real runtime shape.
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

export async function fetchJson<T = GenericJsonBody>(url: string, opts: RequestInit = {}): Promise<JsonResponse<T>> {
  const resp = await fetch(url, opts);
  const body = (await resp.json()) as T;
  return { body, status: resp.status };
}

export async function withHarness(
  fn: (ctx: HarnessContext) => Promise<void>,
  dbPath = ":memory:",
  ownerSubjectId = "cli_owner"
) {
  const server = await startServer({
    ownerAuthSubjectId: ownerSubjectId,
    asPort: 0,
    dbPath,
    dynamicClientRegistrationInitialAccessTokens: [TEST_DCR_INITIAL_ACCESS_TOKEN],
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    rsPort: 0,
    ...TEST_INTROSPECTION_SERVER_OPTS,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;
  const spotifyManifest = JSON.parse(
    readFileSync(join(REFERENCE_IMPL_DIR, "fixtures/seed-manifests/spotify.json"), "utf8")
  ) as TestManifest;

  try {
    await fetchJson(`${asUrl}/connectors`, {
      body: JSON.stringify(spotifyManifest),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    await seedCliGrantInstances(spotifyManifest.connector_id, "Spotify");

    await fn({ asUrl, rsUrl, spotifyManifest });
  } finally {
    await closeServer(server);
  }
}

export async function withNativeHarness(fn: (ctx: NativeHarnessContext) => Promise<void>, ownerSubjectId = "cli_owner") {
  const nativeManifest = JSON.parse(
    readFileSync(join(REFERENCE_IMPL_DIR, "fixtures/seed-manifests/northstar-hr.json"), "utf8")
  ) as TestManifest;
  const server = await startServer({
    ownerAuthSubjectId: ownerSubjectId,
    asPort: 0,
    dbPath: ":memory:",
    nativeManifest,
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    rsPort: 0,
    ...TEST_INTROSPECTION_SERVER_OPTS,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;

  try {
    await fn({ asUrl, nativeManifest, rsUrl });
  } finally {
    await closeServer(server);
  }
}

export function createTempDbPath() {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-cli-db-"));
  return {
    cleanup: () => rmSync(dir, { force: true, recursive: true }),
    dbPath: join(dir, "pdpp.sqlite"),
  };
}

export function startGrantRequest(asUrl: string, params: GrantRequestParams) {
  return fetchJson(`${asUrl}/oauth/par`, {
    body: JSON.stringify({
      authorization_details: [
        {
          access_mode: params.access_mode,
          purpose_code: params.purpose_code,
          purpose_description: params.purpose_description,
          retention: params.retention,
          source:
            params.source ||
            (params.provider_id
              ? { id: params.provider_id, kind: "provider_native" }
              : { id: sourceIdForConnectorId(params.connector_id), kind: "connector" }),
          streams: params.streams,
          type: "https://pdpp.dev/data-access",
        },
      ],
      client_display: params.client_display,
      client_id: params.client_id,
    }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
}

export function approveGrantRequest(
  asUrl: string,
  requestUri: string,
  subjectId: string,
  extra: Record<string, unknown> = {}
) {
  return (async () => {
    const review = await fetchJson<Record<string, unknown>>(`${asUrl}/consent/review`, {
      body: JSON.stringify({ request_uri: requestUri, subject_id: subjectId, ...extra }),
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(review.status, 200, JSON.stringify(review.body));
    const reviewRevision = review.body.approval_review_revision;
    assert.equal(typeof reviewRevision, "string", "consent review must return approval_review_revision");
    return fetchJson<ApprovedGrant>(`${asUrl}/consent/approve`, {
      body: JSON.stringify({ approval_review_revision: reviewRevision, confirm_reviewed_decision: "1", request_uri: requestUri }),
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      method: "POST",
    });
  })();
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

export function updateRegisteredClientRow(clientId: string, updates: Record<string, unknown>) {
  const setParts: string[] = [];
  const binds: unknown[] = [];
  for (const key of ["metadata_json", "token_endpoint_auth_method"]) {
    if (Object.hasOwn(updates, key)) {
      setParts.push(`${key} = ?`);
      binds.push(updates[key]);
    }
  }
  assert.ok(binds.length, "expected registered client row updates");

  getDb()
    .prepare(`UPDATE oauth_clients SET ${setParts.join(", ")} WHERE client_id = ?`)
    .run(...binds, clientId);
}

// Real ingest (`resolveOwnerConnectorNamespace` in server/index.ts) resolves
// the acting owner subject from the REQUEST'S bearer token
// (`getOwnerTokenSubjectId(req)`), independent of `runConnector`'s own
// `ownerSubjectId` option. Direct calls use owner tokens minted by
// `issueOwnerToken(asUrl, "cli_owner")`. Most omit `connectorInstanceId`, so
// this admission callback materializes/resolves that subject's default-account
// binding through the real store. Run-fence scenarios may materialize the same
// binding first and pass its exact id explicitly. This mirrors the production
// wiring in server/index.ts's
// `createController({ admitRunConnection: ... })` and the identical fixture
// already applied in event-spine.test.ts/collection-profile.test.ts.
export function fakeAdmitRunConnection(
  ownerSubjectIdDefault = "cli_owner"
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

function sourceIdForConnectorId(connectorId: string | undefined): string | undefined {
  if (connectorId === undefined || connectorId.includes("://")) {
    return connectorId;
  }
  return `https://registry.pdpp.dev/connectors/${connectorId}`;
}

async function seedDefaultGrantInstance(
  connectorId: string,
  ownerSubjectId: string,
  displayName: string
): Promise<void> {
  const store = createRequestConnectorInstanceStore();
  const connectorKey = canonicalConnectorKey(connectorId) ?? connectorId;
  const connectorInstanceId = makeDefaultAccountConnectorInstanceId(ownerSubjectId, connectorKey);
  if (await store.get(connectorInstanceId)) {
    return;
  }
  const now = new Date().toISOString();
  await store.upsert({
    connectorId: connectorKey,
    connectorInstanceId,
    createdAt: now,
    displayName,
    ownerSubjectId,
    sourceBinding: { fixture: "cli-grant-omission-default-account" },
    sourceBindingKey: connectorInstanceId,
    sourceKind: "account",
    status: "active",
    updatedAt: now,
  });
}

async function seedCliGrantInstances(connectorId: string, displayName: string): Promise<void> {
  await Promise.all(
    CLI_GRANT_FIXTURE_OWNER_SUBJECTS.map((ownerSubjectId) =>
      seedDefaultGrantInstance(connectorId, ownerSubjectId, displayName)
    )
  );
}

export function seedSpotify(rsUrl: string, manifest: TestManifest, ownerToken: string, ownerSubjectId = "cli_owner") {
  const connectorPath = join(REFERENCE_IMPL_DIR, "connectors/seed/index.ts");
  return runConnector({
    admitRunConnection: async ({ connectorId, connectorInstanceId, ownerSubjectId: admittedOwnerSubjectId }) => {
      await Promise.resolve();
      const exactId = makeDefaultAccountConnectorInstanceId(ownerSubjectId, connectorId);
      assert.ok(connectorInstanceId === null || connectorInstanceId === exactId);
      assert.equal(admittedOwnerSubjectId, ownerSubjectId);
      return { connectorId, connectorInstanceId: exactId, ownerSubjectId };
    },
    collectionMode: "full_refresh",
    connectorId: manifest.connector_id,
    connectorPath,
    manifest: manifest as RuntimeConnectorManifest,
    ownerSubjectId,
    ownerToken,
    rsUrl,
    state: null,
  });
}

export async function seedNorthstar(nativeManifest: TestManifest, ownerSubjectId = "cli_owner") {
  const records = [
    {
      data: {
        currency: "USD",
        employee_id: "emp_123",
        employer: "Northstar HR",
        gross_pay: 5400,
        issued_at: "2026-04-16T12:00:00Z",
        net_pay: 3912,
        pay_period_end: "2026-04-15",
        pay_period_start: "2026-04-01",
        statement_id: "ps_2026_04_15",
      },
      emitted_at: "2026-04-16T12:00:00Z",
      key: "ps_2026_04_15",
      stream: "pay_statements",
    },
    {
      data: {
        currency: "USD",
        employee_id: "emp_123",
        employer: "Northstar HR",
        grant_id: "eq_2026_01_01",
        grant_type: "RSU",
        granted_at: "2026-01-01T00:00:00Z",
        quantity: 1200,
        strike_price: 0,
        vesting_end_date: "2030-01-01",
        vesting_start_date: "2026-01-01",
      },
      emitted_at: "2026-01-01T00:00:00Z",
      key: "eq_2026_01_01",
      stream: "equity_grants",
    },
    {
      data: {
        coverage_level: "employee_plus_family",
        currency: "USD",
        effective_date: "2026-01-01",
        employee_cost_monthly: 280,
        employee_id: "emp_123",
        employer: "Northstar HR",
        enrollment_id: "ben_medical_2026",
        plan_name: "Northstar PPO",
      },
      emitted_at: "2026-01-01T00:00:00Z",
      key: "ben_medical_2026",
      stream: "benefits_enrollments",
    },
  ];

  const storageBinding = nativeManifest.storage_binding as { connector_id: string };
  assert.ok(nativeManifest.name, "native manifest includes name");
  assert.ok(nativeManifest.source_declaration, "native manifest includes source_declaration");
  assert.ok(nativeManifest.version, "native manifest includes version");
  await registerConnector(
    {
      connector_id: storageBinding.connector_id,
      display_name: nativeManifest.name,
      protocol_version: nativeManifest.source_declaration.protocol_version,
      source_declaration: nativeManifest.source_declaration,
      streams: nativeManifest.source_declaration.streams,
      version: nativeManifest.version,
    },
    { backfillRetrievalIndexes: false }
  );

  const connectorInstanceId = makeDefaultAccountConnectorInstanceId(ownerSubjectId, storageBinding.connector_id);
  const now = new Date().toISOString();
  await createRequestConnectorInstanceStore().upsert({
    connectorId: storageBinding.connector_id,
    connectorInstanceId,
    createdAt: now,
    displayName: "Northstar HR",
    ownerSubjectId,
    sourceBinding: { fixture: "cli-native-provider" },
    sourceBindingKey: connectorInstanceId,
    sourceKind: "account",
    status: "active",
    updatedAt: now,
  });
  for await (const record of records) {
    await ingestRecord(
      { connector_id: storageBinding.connector_id, connector_instance_id: connectorInstanceId },
      record
    );
  }
}

export function issueNorthstarClientGrant(asUrl: string, nativeManifest: TestManifest, subjectId = "cli_owner") {
  return approveGrant(asUrl, subjectId, {
    access_mode: "continuous",
    client_id: "longview",
    purpose_code: "https://pdpp.dev/purpose/financial_planning",
    purpose_description: "Support compensation planning and verification",
    source: { id: nativeManifest.provider_id, kind: "provider_native" },
    streams: [{ fields: ["*"], name: "pay_statements" }],
  });
}

export async function approveGrant(asUrl: string, subjectId: string, params: GrantRequestParams): Promise<ApprovedGrant> {
  if (params.connector_id) {
    await seedDefaultGrantInstance(params.connector_id, subjectId, "Grant fixture");
  }
  const { body: initiate } = await startGrantRequest(asUrl, params);
  assert.ok(initiate.request_uri, "expected request_uri from PAR");

  const { body: approved } = await approveGrantRequest(asUrl, initiate.request_uri, subjectId);

  return approved;
}

// Strip the one-line "warning: \"pdpp <group> <sub>\" is deprecated; use
// \"pdpp ref <group> <sub>\" instead." emitted by the legacy operator
// aliases (cli/index.ts). The aliases route to the same handlers as
// the canonical `pdpp ref ...` forms, so the warning is operationally
// invisible to test expectations that assert `stderr === ''`. Coverage
// of the deprecation behavior itself lives in the legacy-alias test in cli.test.ts.
const LEGACY_ALIAS_DEPRECATION_RE = /^warning: "pdpp [^"]+" is deprecated; use "[^"]+" instead\.\n/gm;

function scrubLegacyAliasWarning(stderr: string): string {
  return (stderr || "").replace(LEGACY_ALIAS_DEPRECATION_RE, "");
}

interface ExecFileError extends Error {
  readonly code?: number | string | null;
  readonly stderr?: string;
  readonly stdout?: string;
}

function cliEnvironment(env: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...process.env,
    AS_URL: "",
    PDPP_AS_URL: "",
    PDPP_RS_INTROSPECTION_CLIENT_ID: TEST_RS_INTROSPECTION_CREDENTIALS.clientId,
    PDPP_RS_INTROSPECTION_CLIENT_SECRET: TEST_RS_INTROSPECTION_CREDENTIALS.clientSecret,
    PDPP_RS_URL: "",
    RS_URL: "",
    ...env,
  };
}

function parseCliResult(stdout: string, stderr: string) {
  let json: CliJsonBody | null = null;
  if (stdout) {
    try {
      json = JSON.parse(stdout) as CliJsonBody;
    } catch {
      json = null;
    }
  }

  return {
    json,
    stderr: scrubLegacyAliasWarning(stderr),
    stdout,
  };
}

function captureWrite(chunks: Buffer[]) {
  return ((
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void
  ) => {
    const encoding = typeof encodingOrCallback === "string" ? encodingOrCallback : undefined;
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, encoding) : Buffer.from(chunk));
    const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
    done?.();
    return true;
  }) as typeof process.stdout.write;
}

let inProcessCliQueue = Promise.resolve();

async function runCliInProcess(args: readonly string[], env: Record<string, string> = {}) {
  let release!: () => void;
  const previous = inProcessCliQueue;
  inProcessCliQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  const oldStdoutWrite = process.stdout.write;
  const oldStderrWrite = process.stderr.write;
  const oldCwd = process.cwd();
  const oldEnv = { ...process.env };
  const oldExitCode = process.exitCode;

  try {
    Object.assign(process.env, cliEnvironment(env));
    process.chdir(REFERENCE_IMPL_DIR);
    process.stdout.write = captureWrite(stdoutChunks);
    process.stderr.write = captureWrite(stderrChunks);

    const code = await runCliMain(args, { stdout: process.stdout, stderr: process.stderr });
    const stdout = Buffer.concat(stdoutChunks).toString("utf8");
    const stderr = Buffer.concat(stderrChunks).toString("utf8");
    return { code, stderr, stdout };
  } finally {
    process.stdout.write = oldStdoutWrite;
    process.stderr.write = oldStderrWrite;
    process.chdir(oldCwd);
    for (const key of Object.keys(process.env)) {
      delete process.env[key];
    }
    Object.assign(process.env, oldEnv);
    process.exitCode = oldExitCode;
    release();
  }
}

function makeExecFileError(args: readonly string[], result: { code: number; stderr: string; stdout: string }) {
  const error = new Error(`Command failed: ${process.execPath} ${CLI_PATH} ${args.join(" ")}`) as ExecFileError;
  Object.assign(error, { code: result.code, stderr: result.stderr, stdout: result.stdout });
  return error;
}

export async function runCli(args: readonly string[], env: Record<string, string> = {}) {
  const result = await runCliInProcess(args, env);
  if (result.code !== 0) {
    throw makeExecFileError(args, result);
  }
  return parseCliResult(result.stdout, result.stderr);
}

export async function runCliExpectFailure(args: readonly string[], env: Record<string, string> = {}) {
  const result = await runCliInProcess(args, env);
  if (result.code === 0) {
    assert.fail("Expected CLI command to fail");
  }
  return {
    code: result.code,
    stderr: scrubLegacyAliasWarning(result.stderr),
    stdout: result.stdout,
  };
}

export async function runCliSpawned(args: readonly string[], env: Record<string, string> = {}) {
  const { stdout, stderr } = await execFile(process.execPath, [CLI_PATH, ...args], {
    cwd: REFERENCE_IMPL_DIR,
    env: cliEnvironment(env),
  });
  return parseCliResult(stdout, stderr);
}

export async function runCliExpectFailureSpawned(args: readonly string[], env: Record<string, string> = {}) {
  try {
    await execFile(process.execPath, [CLI_PATH, ...args], {
      cwd: REFERENCE_IMPL_DIR,
      env: cliEnvironment(env),
    });
    assert.fail("Expected CLI command to fail");
  } catch (err) {
    const error = err as ExecFileError;
    return {
      code: error.code,
      stderr: scrubLegacyAliasWarning(error.stderr || ""),
      stdout: error.stdout || "",
    };
  }
}

export function waitForRegex(getText: () => string, regex: RegExp, timeoutMs = 5000): Promise<RegExpMatchArray> {
  const deadline = Date.now() + timeoutMs;
  const wait = async (): Promise<RegExpMatchArray> => {
    const match = getText().match(regex);
    if (match) {
      return match;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${regex}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    return wait();
  };
  return wait();
}
