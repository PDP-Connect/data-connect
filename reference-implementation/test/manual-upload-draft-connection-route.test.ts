// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, watch, type FSWatcher } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readShippedManifests } from "./helpers/shipped-manifests.ts";
import { seedEnabledSchedule } from "./helpers/seed-enabled-schedule.ts";

import { importsShareOnePosition } from "../runtime/import-position.ts";
import { listSpineEventsPage, type SpineEventRecord } from "../lib/spine.ts";
import { getDb } from "../server/db.ts";
import { closePostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { startServer } from "../server/index.ts";
import {
  cleanExpiredManualUploadStaging,
  cleanRetryableManualImportSets,
} from "../server/routes/ref-manual-upload-draft-connection.ts";
import { createSqliteSchedulerStore } from "../server/stores/scheduler-store.ts";
import { createSqliteManualUploadArtifactStore } from "../server/stores/manual-upload-artifact-store.ts";
import {
  claimManualImportSet,
  MANUAL_IMPORT_SET_TTL_MS,
  manualImportSetHash,
} from "../server/stores/manual-import-set-store.ts";
import { personScopeFromCheckedSubject, systemScope } from "../server/person-scope.ts";

const OWNER_PASSWORD = "manual-upload-owner-password";
const OWNER_SUBJECT_ID = "owner_local";

interface CloseableServer {
  close: (callback?: (err?: Error) => void) => unknown;
  closeAllConnections: () => void;
}

interface SchedulerManager {
  stop?: () => void;
}

type StartedServer = Awaited<ReturnType<typeof startServer>> & {
  asServer: CloseableServer;
  rsServer: CloseableServer;
  schedulerManager?: SchedulerManager;
};

const validationTasksByServer = new Map<string, Map<string, Promise<void>>>();
const serversByAsUrl = new Map<string, StartedServer>();

async function closeServer(server: StartedServer): Promise<void> {
  server.schedulerManager?.stop?.();
  server.asServer.closeAllConnections();
  server.rsServer.closeAllConnections();
  await Promise.allSettled([
    new Promise((resolve) => server.asServer.close(resolve)),
    new Promise((resolve) => server.rsServer.close(resolve)),
  ]);
}

async function withServer(
  fn: (ctx: { asUrl: string; tmp: string; server: StartedServer }) => Promise<void>,
  options: Pick<NonNullable<Parameters<typeof startServer>[0]>, "connectorPathResolver" | "storageBackend" | "databaseUrl" | "dbPath"> = {}
): Promise<void> {
  const validationTasks: Promise<void>[] = [];
  const tmp = mkdtempSync(join(tmpdir(), "pdpp-manual-upload-"));
  let asUrl = "";
  const server = (await startServer({
    asPort: 0,
    autoEnrollEligibleSchedules: false,
    dbPath: join(tmp, "pdpp.sqlite"),
    onManualUploadValidationTask: (task, artifactId) => {
      // Observe immediately, retain the original rejection, and await every task at teardown.
      task.catch(() => undefined);
      validationTasks.push(task);
      const tasksByArtifact = validationTasksByServer.get(asUrl);
      if (!tasksByArtifact) throw new Error("the server's validation task registry is not ready");
      tasksByArtifact.set(artifactId, task);
    },
    ownerAuthPassword: OWNER_PASSWORD,
    ownerAuthSubjectId: OWNER_SUBJECT_ID,
    quiet: true,
    rsPort: 0,
    ...options,
  })) as StartedServer;
  asUrl = `http://localhost:${server.asPort}`;
  validationTasksByServer.set(asUrl, new Map());
  serversByAsUrl.set(asUrl, server);
  const bodyResults = await Promise.allSettled([fn({ asUrl, server, tmp })]);
  try {
    // A terminal row can precede filesystem cleanup. Only settled task handles
    // establish that this test can release its database and staging directory.
    const taskResults = await Promise.allSettled(validationTasks);
    const failures = [...bodyResults, ...taskResults].filter((result) => result.status === "rejected");
    if (failures.length > 0) {
      throw new AggregateError(
        failures.map((result) => result.reason),
        "Manual upload test or validation failed"
      );
    }
  } finally {
    validationTasksByServer.delete(asUrl);
    serversByAsUrl.delete(asUrl);
    await closeServer(server);
    rmSync(tmp, { force: true, recursive: true });
  }
}

function getRawSetCookieList(resp: Response): string[] {
  if (typeof resp.headers.getSetCookie === "function") {
    return resp.headers.getSetCookie();
  }
  const single = resp.headers.get("set-cookie");
  return single ? [single] : [];
}

function findSetCookiePair(setCookies: readonly string[], name: string): string | null {
  for (const header of setCookies) {
    // biome-ignore lint/style/useDestructuring: localized test assertion preserves its explicit contract.
    const firstPair = header.split(";")[0];
    if (firstPair?.startsWith(`${name}=`)) {
      return firstPair;
    }
  }
  return null;
}

function extractCsrfFieldValue(html: string): string | null {
  // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
  const match = html.match(/<input type="hidden" name="_csrf" value="([^"]+)"\s*\/>/);
  return match?.[1] ?? null;
}

async function login(asUrl: string): Promise<string> {
  const getLogin = await fetch(`${asUrl}/owner/login`, {
    headers: { Accept: "text/html" },
    redirect: "manual",
  });
  const csrfCookie = findSetCookiePair(getRawSetCookieList(getLogin), "pdpp_owner_csrf");
  const csrfField = extractCsrfFieldValue(await getLogin.text());
  const resp = await fetch(`${asUrl}/owner/login`, {
    body: new URLSearchParams({ _csrf: csrfField || "", password: OWNER_PASSWORD, return_to: "/" }).toString(),
    headers: {
      Accept: "text/html",
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: csrfCookie || "",
    },
    method: "POST",
    redirect: "manual",
  });
  const sessionCookie = findSetCookiePair(getRawSetCookieList(resp), "pdpp_owner_session");
  assert.ok(sessionCookie, `expected owner session cookie, got status ${resp.status}`);
  return sessionCookie;
}

interface JsonResult {
  body: unknown;
  resp: Response;
  status: number;
  text: string;
}

async function fetchJson(url: string | URL, opts: RequestInit = {}): Promise<JsonResult> {
  const resp = await fetch(url, opts);
  const text = await resp.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { body, resp, status: resp.status, text };
}

function loadManifest(name: string): unknown {
  const entry = readShippedManifests().find((candidate) => candidate.file === `${name}.json`);
  if (!entry) {
    throw new Error(`no polyfill manifest found for ${name}.json`);
  }
  return entry.manifest;
}

async function registerConnector(asUrl: string, name: string): Promise<void> {
  const resp = await fetch(`${asUrl}/connectors`, {
    body: JSON.stringify(loadManifest(name)),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(resp.status, 201, `register ${name} failed: ${resp.status}`);
}

// biome-ignore lint/suspicious/useAwait: localized test assertion preserves its explicit contract.
async function getSetup(asUrl: string, cookie: string, connectorId: string): Promise<JsonResult> {
  return fetchJson(`${asUrl}/_ref/connectors/${encodeURIComponent(connectorId)}/manual-upload-setup`, {
    headers: { Accept: "application/json", Cookie: cookie },
  });
}

const VALID_TIMELINE_BODY = JSON.stringify({
  locations: [
    {
      latitudeE7: 377_749_000,
      longitudeE7: -1_224_194_000,
      timestampMs: "1717595122000",
    },
  ],
});

interface UploadOptions {
  connectionId?: string;
  displayName?: string;
  deferPublication?: boolean;
}

// biome-ignore lint/suspicious/useAwait: localized test assertion preserves its explicit contract.
async function createDraft(
  asUrl: string,
  cookie: string,
  connectorId: string,
  fileName = "Timeline.json",
  body: string | Buffer = VALID_TIMELINE_BODY,
  options: UploadOptions = {}
): Promise<JsonResult> {
  const url = new URL(`${asUrl}/_ref/connectors/${encodeURIComponent(connectorId)}/manual-upload-draft-connection`);
  url.searchParams.set("file_name", fileName);
  if (options.connectionId) {
    url.searchParams.set("connection_id", options.connectionId);
  }
  if (options.displayName) {
    url.searchParams.set("display_name", options.displayName);
  }
  return fetchJson(url, {
    body,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/vnd.pdpp.manual-upload",
      Cookie: cookie,
    },
    method: "POST",
  });
}

// biome-ignore lint/suspicious/useAwait: localized test assertion preserves its explicit contract.
async function validateUpload(
  asUrl: string,
  cookie: string,
  connectorId: string,
  fileName = "Timeline.json",
  body: string | Buffer = VALID_TIMELINE_BODY,
  options: UploadOptions = {}
): Promise<JsonResult> {
  const url = new URL(`${asUrl}/_ref/connectors/${encodeURIComponent(connectorId)}/manual-upload-validation-preview`);
  url.searchParams.set("file_name", fileName);
  if (options.connectionId) {
    url.searchParams.set("connection_id", options.connectionId);
  }
  if (options.displayName) {
    url.searchParams.set("display_name", options.displayName);
  }
  return fetchJson(url, {
    body,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/vnd.pdpp.manual-upload",
      Cookie: cookie,
    },
    method: "POST",
  });
}

// biome-ignore lint/suspicious/useAwait: localized test assertion preserves its explicit contract.
async function stageUpload(
  asUrl: string,
  cookie: string,
  connectorId: string,
  fileName = "Timeline.json",
  body: string | Buffer = VALID_TIMELINE_BODY,
  options: UploadOptions = {}
): Promise<JsonResult> {
  const url = new URL(`${asUrl}/_ref/connectors/${encodeURIComponent(connectorId)}/manual-upload-staged-artifact`);
  url.searchParams.set("file_name", fileName);
  if (options.connectionId) {
    url.searchParams.set("connection_id", options.connectionId);
  }
  if (options.displayName) {
    url.searchParams.set("display_name", options.displayName);
  }
  if (options.deferPublication) url.searchParams.set("defer_publication", "true");
  return fetchJson(url, {
    body,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/vnd.pdpp.manual-upload",
      Cookie: cookie,
    },
    method: "POST",
  });
}

// biome-ignore lint/suspicious/useAwait: localized test assertion preserves its explicit contract.
async function getArtifact(asUrl: string, cookie: string, artifactId: string): Promise<JsonResult> {
  return fetchJson(`${asUrl}/_ref/manual-upload/artifacts/${encodeURIComponent(artifactId)}`, {
    headers: { Accept: "application/json", Cookie: cookie },
  });
}

interface ArtifactBody {
  status?: string;
  [key: string]: unknown;
}

// The manual-upload routes return a family of distinct response shapes
// (setup descriptor, draft connection, validation preview, staged artifact,
// known-artifact receipt, connection list, error envelope). Rather than one
// interface per endpoint, this covers the union of fields the tests below
// actually assert on -- every field is optional and `unknown`/loosely typed
// where the endpoint-specific shape varies, matching how the real routes
// return plain JSON with no shared response schema.
interface ManualUploadBody {
  already_imported?: boolean;
  accepted_file_extensions?: string[];
  accepted_file_names?: string[];
  acquisition_methods?: { platform?: string; posture?: string }[];
  artifact_id?: string;
  batch_id?: string;
  import_set_id?: string;
  connection_id?: string | null;
  connector_id?: string;
  data?: {
    data?: { connection_id?: string; connector_id?: string }[];
  };
  display_name?: string;
  duplicate?: { connection_id?: string } | null;
  error?: { code?: string; param?: string; message?: string; already_imported?: boolean };
  help_url?: string;
  label?: string;
  large_file_fallback?: string;
  max_file_bytes?: number;
  next_step?: { kind?: string };
  object?: string;
  status?: string;
  uploaded_file_name?: string;
  validation?: {
    status?: string;
    detected_format?: string;
    estimated_points?: number;
    estimated_messages?: number;
    estimated_attachments?: number;
    date_range?: { start?: string; end?: string };
    source_identity?: { title?: string };
    media_coverage?: { status?: string; attached_media_files?: number };
  };
  validation_expectations?: string[];
}

async function waitForArtifact(
  asUrl: string,
  cookie: string,
  artifactId: string,
  expectedStatuses: readonly string[],
  timeoutMs = 30_000
): Promise<JsonResult> {
  const task = validationTasksByServer.get(asUrl)?.get(artifactId);
  if (!task) {
    throw new Error(`validation task for artifact ${artifactId} was not observed before the route returned`);
  }
  await withDeadline(task, timeoutMs, `validation task for artifact ${artifactId} did not settle`);
  const result = await getArtifact(asUrl, cookie, artifactId);
  const body = result.body as ArtifactBody;
  if (result.status !== 200 || body.status === undefined || !expectedStatuses.includes(body.status)) {
    throw new Error(
      `artifact ${artifactId} reached HTTP ${result.status} / ${String(body.status)}; expected [${expectedStatuses.join(", ")}]`
    );
  }
  return result;
}

class TestDeadlineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TestDeadlineError";
  }
}

function withDeadline<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      // Failure-only bound: successful tests wait for the task or controller signal.
      timer = setTimeout(() => reject(new TestDeadlineError(`${message} within ${timeoutMs}ms`)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

function waitForOpenStagingFile(namespace: string, contents: string, timeoutMs = 5_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const watchers = new Set<FSWatcher>();
    const watchedDirectories = new Set<string>();
    const watchedFiles = new Set<string>();
    let settled = false;

    const finish = (path?: string, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const watcher of watchers) watcher.close();
      if (error) reject(error);
      else if (path) resolve(path);
    };

    const inspect = (path: string) => {
      try {
        if (readFileSync(path, "utf8") === contents) finish(path);
      } catch {
        // The write stream may not have created or finished the file yet.
      }
    };

    const watchFile = (path: string) => {
      if (watchedFiles.has(path)) return;
      watchedFiles.add(path);
      try {
        const watcher = watch(path, () => inspect(path));
        watcher.on("error", (error) => finish(undefined, error));
        watchers.add(watcher);
      } catch {
        watchedFiles.delete(path);
        return;
      }
      inspect(path);
    };

    const watchArtifactDirectory = (directory: string) => {
      if (watchedDirectories.has(directory)) return;
      watchedDirectories.add(directory);
      try {
        const watcher = watch(directory, (_event, filename) => {
          if (!filename || filename.toString() === "Timeline.json") {
            watchFile(join(directory, "Timeline.json"));
          }
        });
        watcher.on("error", (error) => finish(undefined, error));
        watchers.add(watcher);
      } catch {
        watchedDirectories.delete(directory);
        return;
      }
      watchFile(join(directory, "Timeline.json"));
    };

    const inspectStagingDirectories = () => {
      let entries: string[];
      try {
        entries = readdirSync(namespace);
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry !== "mua_abandoned") watchArtifactDirectory(join(namespace, entry));
      }
    };

    const timer = setTimeout(
      () => finish(undefined, new Error(`staging file did not contain the request body within ${timeoutMs}ms`)),
      timeoutMs
    );

    try {
      const watcher = watch(namespace, inspectStagingDirectories);
      watcher.on("error", (error) => finish(undefined, error));
      watchers.add(watcher);
    } catch (error) {
      finish(undefined, error instanceof Error ? error : new Error(String(error)));
      return;
    }
    // This timer only turns a missing filesystem event into a named failure.
    inspectStagingDirectories();
  });
}

interface ZipEntry {
  data: Buffer | string;
  name: string;
}

function makeStoredZip(entries: readonly ZipEntry[]): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04_03_4b_50, 0);
    local.writeUInt16LE(0x08_00, 6);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    chunks.push(local, name, data);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02_01_4b_50, 0);
    directory.writeUInt16LE(20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(0x08_00, 8);
    directory.writeUInt32LE(data.length, 20);
    directory.writeUInt32LE(data.length, 24);
    directory.writeUInt16LE(name.length, 28);
    directory.writeUInt32LE(offset, 42);
    central.push(directory, name);
    offset += local.length + name.length + data.length;
  }
  const centralStart = offset;
  const centralBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06_05_4b_50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(centralStart, 16);
  return Buffer.concat([...chunks, centralBytes, end]);
}

// biome-ignore lint/suspicious/useAwait: localized test assertion preserves its explicit contract.
async function listConnections(asUrl: string, cookie: string): Promise<JsonResult> {
  return fetchJson(`${asUrl}/_ref/connections`, {
    headers: { Accept: "application/json", Cookie: cookie },
  });
}

function asBody(body: unknown): ManualUploadBody {
  return body as ManualUploadBody;
}

function requireConnectionId(connectionId: string | null | undefined): string {
  assert.ok(connectionId, "expected a connection_id");
  return connectionId;
}

function findManualUploadAudit(resp: Response, outcome: string, operation = "create"): SpineEventRecord {
  const traceId = resp.headers.get("PDPP-Reference-Trace-Id");
  assert.ok(traceId, "manual-upload response should carry a trace id");
  assert.ok(traceId.startsWith("trc_"), "manual-upload response trace id should have the trc_ prefix");
  const page = listSpineEventsPage("trace", traceId, { subjectId: OWNER_SUBJECT_ID, limit: 20 });
  const event = page.events.find(
    (entry) => entry.event_type === `owner.connection.manual_upload_draft.${operation}` && entry.status === outcome
  );
  assert.ok(event, `expected manual_upload_draft.${operation} audit (${outcome})`);
  return event;
}

test("manual/upload setup descriptor is manifest-authored", async () => {
  await withServer(async ({ asUrl }) => {
    await registerConnector(asUrl, "google_maps");
    const cookie = await login(asUrl);
    const { status, body: rawBody, text } = await getSetup(asUrl, cookie, "google-maps");
    const body = asBody(rawBody);
    assert.equal(status, 200, text);
    assert.equal(body.object, "manual_upload_setup");
    assert.equal(body.connector_id, "google-maps");
    assert.equal(body.display_name, "Google Maps Timeline Import");
    assert.equal(body.label, "Google Maps Timeline export file");
    assert.ok(
      body.acquisition_methods?.some((method) => method.platform === "android" && method.posture === "primary")
    );
    assert.ok(body.acquisition_methods?.some((method) => method.platform === "ios" && method.posture === "primary"));
    assert.ok(body.accepted_file_names?.includes("Timeline.json"));
    assert.ok(body.help_url?.startsWith("https://support.google.com/maps/"));
    assert.ok(body.large_file_fallback?.includes("deployment limit"));
    assert.equal(body.max_file_bytes, 104_857_600);
    assert.ok(body.validation_expectations?.includes("Detected Timeline format"));
    assert.equal(Object.hasOwn(body, "import_dir"), false, "setup response must not leak server paths");
    assert.equal(Object.hasOwn(body, "import_dir_env_var"), false, "setup response must not expose env-var plumbing");
  });
});

test("WhatsApp manual/upload setup accepts large browser-staged media exports", async () => {
  await withServer(async ({ asUrl }) => {
    await registerConnector(asUrl, "whatsapp");
    const cookie = await login(asUrl);
    const { status, body: rawBody, text } = await getSetup(asUrl, cookie, "whatsapp");
    const body = asBody(rawBody);
    assert.equal(status, 200, text);
    assert.equal(body.object, "manual_upload_setup");
    assert.equal(body.connector_id, "whatsapp");
    assert.equal(body.max_file_bytes, 20 * 1024 * 1024 * 1024);
    assert.ok(body.large_file_fallback?.includes("deployment limit"));
    assert.ok(body.accepted_file_extensions?.includes(".zip"));
  });
});

test("owner upload creates an invisible draft with connection-scoped import binding", async () => {
  await withServer(async ({ asUrl, tmp }) => {
    await registerConnector(asUrl, "google_maps");
    const cookie = await login(asUrl);
    const created = await createDraft(asUrl, cookie, "google-maps");
    const createdBody = asBody(created.body);
    assert.equal(created.status, 201, created.text);
    assert.equal(createdBody.object, "manual_upload_draft_connection");
    assert.equal(createdBody.connector_id, "google-maps");
    assert.equal(createdBody.status, "draft");
    assert.equal(createdBody.uploaded_file_name, "Timeline.json");
    assert.equal(createdBody.validation?.status, "valid");
    assert.equal(createdBody.validation?.detected_format, "legacy_records");
    assert.equal(createdBody.validation?.estimated_points, 1);
    assert.equal(createdBody.validation?.date_range?.start, "2024-06-05T13:45:22.000Z");
    assert.equal(createdBody.next_step?.kind, "run_connection");
    assert.equal(Object.hasOwn(createdBody, "import_dir"), false, "create response must not leak server paths");
    assert.ok(!created.text.includes(tmp), "create response must not include the data directory path");

    const connectionId = createdBody.connection_id;
    assert.ok(connectionId?.startsWith("cin_"), "draft has a connection_id");
    const audit = findManualUploadAudit(created.resp, "succeeded");
    const auditData = audit.data as { connection_id?: string; connector_id?: string } | undefined;
    assert.equal(audit.actor_type, "owner_session");
    assert.equal(auditData?.connection_id, connectionId);
    assert.equal(auditData?.connector_id, "google-maps");

    const list = await listConnections(asUrl, cookie);
    const listBody = list.body as { data?: { connection_id?: string }[] };
    assert.equal(list.status, 200);
    assert.equal(
      listBody.data?.some((connection) => connection.connection_id === connectionId),
      false,
      "manual upload draft must stay hidden until first ingest"
    );

    const row = getDb()
      .prepare(
        `SELECT source_kind, source_binding_key, source_binding_json
           FROM connector_instances
          WHERE connector_instance_id = ?`
      )
      .get(connectionId) as { source_kind: string; source_binding_key: string; source_binding_json: string };
    assert.equal(row.source_kind, "manual");
    // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
    assert.match(row.source_binding_key, /^manual_upload_draft_/);
    const binding = JSON.parse(row.source_binding_json) as {
      kind: string;
      import_dir_env_var: string;
      acquisition_method: string;
      import_validation: { status: string; detected_format: string; estimated_points: number };
      uploaded_file_name: string;
      import_dir: string;
    };
    assert.equal(binding.kind, "manual_upload_draft");
    assert.equal(binding.import_dir_env_var, "GOOGLE_MAPS_TIMELINE_DIR");
    assert.equal(binding.acquisition_method, "owner_artifact");
    assert.equal(binding.import_validation.status, "valid");
    assert.equal(binding.import_validation.detected_format, "legacy_records");
    assert.equal(binding.import_validation.estimated_points, 1);
    assert.equal(binding.uploaded_file_name, "Timeline.json");
    assert.ok(binding.import_dir.startsWith(join(tmp, "imports", "google-maps")), binding.import_dir);
    assert.deepEqual(readdirSync(binding.import_dir), []);
    assert.ok(createdBody.batch_id);
    assert.equal(
      readFileSync(join(tmp, "imports", "_sets", createdBody.batch_id, "Timeline.json"), "utf8"),
      VALID_TIMELINE_BODY
    );

    const batch = getDb()
      .prepare(
        `SELECT acquisition_method, artifact_sha256, connector_instance_id, parsed_count, accepted_count, status
           FROM acquisition_batches
          WHERE connector_instance_id = ?`
      )
      .get(connectionId) as {
      acquisition_method: string;
      artifact_sha256: string;
      connector_instance_id: string;
      parsed_count: number;
      accepted_count: number;
      status: string;
    };
    assert.equal(batch.acquisition_method, "owner_artifact");
    assert.equal(batch.connector_instance_id, connectionId);
    // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
    assert.equal(batch.artifact_sha256, null);
    assert.equal(batch.parsed_count, 1);
    assert.equal(batch.accepted_count, 0);
    assert.equal(batch.status, "validated");
  });
});

test("owner upload preview validates without creating a draft or writing acquisition state", async () => {
  await withServer(async ({ asUrl }) => {
    await registerConnector(asUrl, "google_maps");
    const cookie = await login(asUrl);

    const preview = await validateUpload(asUrl, cookie, "google-maps");
    const previewBody = asBody(preview.body);
    assert.equal(preview.status, 200, preview.text);
    assert.equal(previewBody.object, "manual_upload_validation_preview");
    assert.equal(previewBody.connector_id, "google-maps");
    assert.equal(previewBody.uploaded_file_name, "Timeline.json");
    assert.equal(previewBody.validation?.status, "valid");
    assert.equal(previewBody.validation?.estimated_points, 1);
    assert.equal(previewBody.duplicate, null);
    assert.equal(previewBody.next_step?.kind, "confirm_import");

    const connectionRows = (
      getDb().prepare("SELECT COUNT(*) AS count FROM connector_instances").get() as { count: number }
    ).count;
    assert.equal(connectionRows, 0, "validation preview must not create a draft connection");
    const batchRows = (getDb().prepare("SELECT COUNT(*) AS count FROM acquisition_batches").get() as { count: number })
      .count;
    assert.equal(batchRows, 0, "validation preview must not create an acquisition batch");
    const artifactRows = (getDb().prepare("SELECT COUNT(*) AS count FROM manual_upload_artifacts").get() as { count: number }).count;
    assert.equal(artifactRows, 0, "the preview must release its temporary staging claim");
    findManualUploadAudit(preview.resp, "succeeded", "validate");
  });
});

test("staged owner upload returns before validation and exposes durable artifact status", async () => {
  await withServer(async ({ asUrl, tmp }) => {
    await registerConnector(asUrl, "google_maps");
    const cookie = await login(asUrl);

    const staged = await stageUpload(asUrl, cookie, "google-maps");
    const stagedBody = asBody(staged.body);
    assert.equal(staged.status, 202, staged.text);
    assert.equal(stagedBody.object, "manual_upload_artifact");
    // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
    assert.match(stagedBody.artifact_id ?? "", /^mua_/);
    assert.equal(stagedBody.connection_id, null);
    assert.equal(stagedBody.status, "uploaded");
    assert.equal(stagedBody.next_step?.kind, "poll_artifact");
    assert.equal(Object.hasOwn(stagedBody, "import_dir"), false, "staged response must not leak server paths");
    assert.ok(!staged.text.includes(tmp), "staged response must not include server paths");

    assert.ok(stagedBody.artifact_id, "staged response must carry an artifact_id");
    const done = await waitForArtifact(asUrl, cookie, stagedBody.artifact_id, ["staged"]);
    assert.ok(done, "expected the artifact to reach a terminal status");
    const doneBody = asBody(done.body);
    assert.equal(done.status, 200, done.text);
    assert.equal(doneBody.status, "staged");
    // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
    assert.match(doneBody.connection_id ?? "", /^cin_/);
    assert.equal(doneBody.validation?.status, "valid");
    assert.equal(doneBody.next_step?.kind, "run_connection");

    const row = getDb()
      .prepare(
        `SELECT status, artifact_sha256, acquisition_batch_id
           FROM manual_upload_artifacts
          WHERE artifact_id = ?`
      )
      .get(stagedBody.artifact_id) as { status: string; artifact_sha256: string; acquisition_batch_id: string };
    assert.equal(row.status, "staged");
    // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
    assert.match(row.artifact_sha256, /^[0-9a-f]{64}$/);
    // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
    assert.match(row.acquisition_batch_id, /^ab_/);

    const batch = getDb()
      .prepare(
        `SELECT status, connector_instance_id, uploaded_file_name
           FROM acquisition_batches
          WHERE batch_id = ?`
      )
      .get(row.acquisition_batch_id) as { status: string; connector_instance_id: string; uploaded_file_name: string };
    assert.equal(batch.status, "validated");
    assert.equal(batch.connector_instance_id, doneBody.connection_id);
    assert.equal(batch.uploaded_file_name, "Timeline.json");
  });
});

const STRAVA_ROWS = [
  "Activity ID,Activity Date,Activity Name,Activity Type,Activity Description,Elapsed Time,Distance,Moving Time,Elevation Gain,Elapsed Time,Distance",
  '1001,"Nov 24, 2026, 8:00:00 AM",Lighthouse Loop,Ride,Practice activity,3600,24.80,3180,135,3600,24800',
  '1002,"Nov 25, 2026, 8:00:00 AM",Meadow Loop,Ride,Practice activity,1800,11.50,1560,40,1800,11500',
].join("\n");

const APPLE_EXPORT = `<?xml version="1.0" encoding="UTF-8"?>
<HealthData locale="en_US">
<ExportDate value="2026-09-01 12:00:00 -0500"/>
<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Practice" unit="count" creationDate="2026-06-05 08:00:00 -0500" startDate="2026-06-05 08:00:00 -0500" endDate="2026-06-05 08:05:00 -0500" value="120"/>
</HealthData>`;

for (const [connector, stream, fileName, body, count] of [
  ["apple_health", "activity", "export.xml", APPLE_EXPORT, 1],
  ["strava", "activities", "activities.csv", STRAVA_ROWS, 2],
  ["whatsapp", "messages", "WhatsApp Chat - Practice.txt", "[6/5/24, 9:15:22 AM] Practice: Hello there", 1],
  ["google_maps", "timeline_points", "Timeline.json", VALID_TIMELINE_BODY, 1],
] as const) {
  test(`staged browser upload reaches the shipped ${connector} connector`, {
    skip: connector === "apple_health" && !process.env.PDPP_REPRO_APPLE_ENTRYPOINT
      ? "Set PDPP_REPRO_APPLE_ENTRYPOINT to the pinned Apple Health collection profile"
      : false,
  }, async () => {
    await withServer(async ({ asUrl, tmp }) => {
      await registerConnector(asUrl, connector);
      const cookie = await login(asUrl);
      const staged = await stageUpload(asUrl, cookie, connector.replaceAll("_", "-"), fileName, body);
      assert.equal(staged.status, 202, staged.text);
      const artifactId = asBody(staged.body).artifact_id;
      assert.ok(artifactId);
      const done = await waitForArtifact(asUrl, cookie, artifactId, ["staged", "failed"]);
      assert.equal(asBody(done.body).status, "staged", done.text);
      const row = getDb()
        .prepare("SELECT source_binding_json FROM connector_instances WHERE connector_instance_id = ?")
        .get(asBody(done.body).connection_id ?? "") as { source_binding_json: string };
      const binding = JSON.parse(row.source_binding_json) as { import_dir: string; import_dir_env_var: string };
      const connectorPath =
        {
          apple_health: process.env.PDPP_REPRO_APPLE_ENTRYPOINT,
          strava: process.env.PDPP_REPRO_STRAVA_ENTRYPOINT,
          whatsapp: process.env.PDPP_REPRO_WHATSAPP_ENTRYPOINT,
          google_maps: process.env.PDPP_REPRO_MAPS_ENTRYPOINT,
        }[connector] ?? fileURLToPath(import.meta.resolve(`@pdpp/polyfill-connectors/connectors/${connector}`));
      const batchId = asBody(done.body).batch_id;
      assert.ok(batchId);
      const root = join(tmp, "imports", "_sets", batchId);
      assert.deepEqual(readdirSync(root), [fileName]);
      const result = spawnSync(process.execPath, [connectorPath], {
        encoding: "utf8",
        env: { ...process.env, [binding.import_dir_env_var]: root },
        input: `${JSON.stringify({ run_id: "run_test_artifact", scope: { streams: [{ name: stream }] }, state: {}, type: "START" })}\n`,
        timeout: 10_000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      const messages = result.stdout.trim().split("\n").map((line) => JSON.parse(line) as { stream?: string; type: string });
      assert.equal(messages.filter((message) => message.type === "RECORD" && message.stream === stream).length, count, result.stdout);
    });
  });
}

test("a successfully staged upload leaves no orphaned _staging directory behind", async () => {
  await withServer(async ({ asUrl, tmp }) => {
    await registerConnector(asUrl, "google_maps");
    const cookie = await login(asUrl);

    const staged = await stageUpload(asUrl, cookie, "google-maps");
    const stagedBody = asBody(staged.body);
    assert.ok(stagedBody.artifact_id, "staged response must carry an artifact_id");
    const done = await waitForArtifact(asUrl, cookie, stagedBody.artifact_id, ["staged"]);
    assert.equal(asBody(done?.body).status, "staged");

    // validateAndStageArtifact rename()s the file out of
    // _staging/<connectorId>/<artifactId>/ into its final location, but
    // previously never removed the now-empty per-artifact staging directory
    // — every successful upload orphaned one directory forever. The whole
    // _staging tree for this connector must be empty (or absent) once the
    // one upload in this test has reached "staged".
    const stagingRoot = join(tmp, "imports", "_staging", "google-maps");
    if (existsSync(stagingRoot)) {
      const leftoverArtifactDirs = readdirSync(stagingRoot);
      assert.deepEqual(leftoverArtifactDirs, [], `expected no orphaned staging dirs, found: ${leftoverArtifactDirs}`);
    }
  });
});

test("teardown waits for validation cleanup after the artifact reaches failed status", async (t) => {
  const originalRm = fsPromises.rm;
  let releaseCleanup!: () => void;
  const cleanupGate = new Promise<void>((resolve) => {
    releaseCleanup = resolve;
  });
  let cleanupStarted!: () => void;
  const cleanupEntered = new Promise<void>((resolve) => {
    cleanupStarted = resolve;
  });
  // The body reports its own outcome. A failed assertion must reach the test
  // even while the held cleanup keeps teardown (and so `run`) from settling.
  let bodySettled!: (outcome: PromiseSettledResult<void>) => void;
  const bodyDone = new Promise<PromiseSettledResult<void>>((resolve) => {
    bodySettled = resolve;
  });
  let tmpPath = "";
  let finished = false;
  let closeStarted = false;
  const rmMock = t.mock.method(fsPromises, "rm", async (...[path, options]: Parameters<typeof fsPromises.rm>) => {
    if (tmpPath && String(path).startsWith(join(tmpPath, "imports", "_staging"))) {
      cleanupStarted();
      await cleanupGate;
    }
    return originalRm(path, options);
  });
  syncBuiltinESMExports();
  const run = withServer(async (context) => {
    try {
      await uploadUntilCleanupHeld(context);
      bodySettled({ status: "fulfilled", value: undefined });
    } catch (error) {
      bodySettled({ reason: error, status: "rejected" });
      throw error;
    }
  });
  async function uploadUntilCleanupHeld({ asUrl, tmp, server }: { asUrl: string; tmp: string; server: StartedServer }) {
    tmpPath = tmp;
    const originalClose = server.asServer.close;
    t.mock.method(server.asServer, "close", function (this: CloseableServer, callback?: (err?: Error) => void) {
      closeStarted = true;
      return originalClose.call(this, callback);
    });
    await registerConnector(asUrl, "google_maps");
    const cookie = await login(asUrl);
    const staged = await stageUpload(asUrl, cookie, "google-maps", "Timeline.json", '{"not":"timeline"}');
    assert.equal(staged.status, 202, staged.text);
    const artifactId = asBody(staged.body).artifact_id;
    assert.ok(artifactId);
    // Validation persists the failed status before it removes the staged file.
    // This test holds that removal open to prove teardown waits for the task,
    // so wait for the removal hook and read the already-persisted status.
    await withDeadline(cleanupEntered, 30_000, "validation staging cleanup did not start after failed status was persisted");
    const failed = await getArtifact(asUrl, cookie, artifactId);
    const failedBody = asBody(failed.body);
    if (failed.status !== 200 || failedBody.status !== "failed") {
      throw new Error(`artifact ${artifactId} reached HTTP ${failed.status} / ${String(failedBody.status)}; expected failed`);
    }
  }
  const observed = run.finally(() => {
    finished = true;
  });
  // Attach now so even a premature teardown failure cannot become unhandled.
  observed.catch(() => undefined);
  try {
    // `run` settles first only if the server never started the body.
    const bodyOutcome = await Promise.race([
      bodyDone,
      observed.then(
        (): PromiseSettledResult<void> => ({ status: "fulfilled", value: undefined }),
        (reason: unknown): PromiseSettledResult<void> => ({ reason, status: "rejected" })
      ),
    ]);
    if (bodyOutcome.status === "rejected") {
      throw bodyOutcome.reason;
    }
    // Flush the callback continuation so teardown reaches its task wait.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(closeStarted, false, "server closure must wait for the actual task");
    assert.equal(finished, false, "terminal status must not release an unfinished validation task");
    assert.equal(existsSync(tmpPath), true, "the task still owns its directory");
    releaseCleanup();
    await observed;
    assert.equal(existsSync(tmpPath), false);
  } finally {
    releaseCleanup();
    await observed.catch(() => undefined);
    rmMock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a validation filesystem failure rejects teardown after cleanup", async (t) => {
  const originalLink = fsPromises.link;
  const failure = new Error("injected validation publish failure");
  let tmpPath = "";
  const linkMock = t.mock.method(
    fsPromises,
    "link",
    async (...[from, to]: Parameters<typeof fsPromises.link>) => {
      if (tmpPath && String(from).startsWith(join(tmpPath, "imports", "_staging"))) {
        throw failure;
      }
      return await originalLink(from, to);
    }
  );
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      withServer(async ({ asUrl, tmp }) => {
        tmpPath = tmp;
        await registerConnector(asUrl, "google_maps");
        const cookie = await login(asUrl);
        const staged = await stageUpload(asUrl, cookie, "google-maps", "Timeline.json", VALID_TIMELINE_BODY);
        assert.equal(staged.status, 202, staged.text);
        const artifactId = asBody(staged.body).artifact_id;
        assert.ok(artifactId);
        await waitForArtifact(asUrl, cookie, artifactId, ["failed"]);
      }),
      (error: unknown) => error instanceof AggregateError && error.errors.includes(failure)
    );
    assert.equal(existsSync(tmpPath), false, "rejection must still release the test directory");
  } finally {
    linkMock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a roughly 200 MiB WhatsApp .txt upload streams to disk and validates successfully", async () => {
  // Exercise the real HTTP upload and validation path with a generated stream.
  // This fixture does not exceed 1 GiB or assert a memory-growth bound; the
  // no-whole-file-read test separately checks file buffering by interception.
  await withServer(async ({ asUrl }) => {
    await registerConnector(asUrl, "whatsapp");
    const cookie = await login(asUrl);

    const targetBytes = 200 * 1024 * 1024; // Exercise a large streamed body without a multi-GiB fixture.
    const oneMessage =
      `[6/5/24, 9:15:22 AM] Alice: ${"Hello there, this is a realistically-sized conversational message for the test. ".repeat(48)}\n`;
    // Keep the same 200 MiB HTTP stream, but validate about 55,000 longer messages instead of 1.7 million short ones.
    const chunkBuffer = Buffer.from(oneMessage.repeat(256), "utf8");
    const chunkBytes = chunkBuffer.byteLength;
    let sent = 0;
    const bodyStream = new ReadableStream({
      pull(controller) {
        if (sent >= targetBytes) {
          controller.close();
          return;
        }
        controller.enqueue(chunkBuffer);
        sent += chunkBytes;
      },
    });

    const url = new URL(`${asUrl}/_ref/connectors/whatsapp/manual-upload-staged-artifact`);
    url.searchParams.set("file_name", "WhatsApp Chat - Large.txt");
    const resp = await fetch(url, {
      body: bodyStream,
      duplex: "half",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/vnd.pdpp.manual-upload",
        Cookie: cookie,
      },
      method: "POST",
    });
    const stagedBody = (await resp.json()) as { artifact_id?: string; status?: string };
    assert.equal(resp.status, 202, JSON.stringify(stagedBody));
    assert.ok(stagedBody.artifact_id, "expected an artifact_id");

    // Validating the roughly 200 MiB fixture can be slow on a loaded host.
    const done = await waitForArtifact(asUrl, cookie, stagedBody.artifact_id, ["staged", "failed"], 240_000);
    const doneBody = asBody(done?.body);
    assert.equal(doneBody.status, "staged", JSON.stringify(doneBody));
    assert.equal(doneBody.validation?.status, "valid");
  });
});

test("staged uploads attach multiple files to one explicit manual-upload source", async () => {
  await withServer(async ({ asUrl }) => {
    await registerConnector(asUrl, "whatsapp");
    const cookie = await login(asUrl);

    const first = await stageUpload(
      asUrl,
      cookie,
      "whatsapp",
      "WhatsApp Chat - Practice.txt",
      "[6/5/24, 9:15:22 AM] Practice: Hello",
      { displayName: "the owner WhatsApp" }
    );
    const firstBody = asBody(first.body);
    assert.equal(first.status, 202, first.text);
    assert.ok(firstBody.artifact_id, "first staged upload must carry an artifact_id");
    const firstDone = await waitForArtifact(asUrl, cookie, firstBody.artifact_id, ["staged"]);
    assert.ok(firstDone, "expected the first artifact to reach a terminal status");
    const firstDoneBody = asBody(firstDone.body);
    assert.equal(firstDoneBody.status, "staged");
    // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
    assert.match(firstDoneBody.connection_id ?? "", /^cin_/);

    const second = await stageUpload(
      asUrl,
      cookie,
      "whatsapp",
      "WhatsApp Chat - Practice.txt",
      "[6/6/24, 10:15:22 AM] Practice: Second message",
      { connectionId: requireConnectionId(firstDoneBody.connection_id) }
    );
    const secondBody = asBody(second.body);
    assert.equal(second.status, 202, second.text);
    assert.equal(secondBody.connection_id, firstDoneBody.connection_id);
    assert.ok(secondBody.artifact_id, "second staged upload must carry an artifact_id");
    const secondDone = await waitForArtifact(asUrl, cookie, secondBody.artifact_id, ["staged"]);
    assert.ok(secondDone, "expected the second artifact to reach a terminal status");
    const secondDoneBody = asBody(secondDone.body);
    assert.equal(secondDoneBody.status, "staged");
    assert.equal(secondDoneBody.connection_id, firstDoneBody.connection_id);

    const rowCount = (getDb().prepare("SELECT COUNT(*) AS count FROM connector_instances").get() as { count: number })
      .count;
    assert.equal(rowCount, 1, "explicit same-source staged uploads must not create another connection");
    const uploads = getDb()
      .prepare("SELECT final_path FROM manual_upload_artifacts WHERE connector_instance_id = ?")
      .all(firstDoneBody.connection_id) as { final_path: string }[];
    assert.equal(uploads.length, 2);
    assert.equal(new Set(uploads.map(({ final_path }) => final_path)).size, 2);
    assert.ok(uploads.every(({ final_path }) => final_path.endsWith("/WhatsApp Chat - Practice.txt")));
    assert.deepEqual(uploads.map(({ final_path }) => readFileSync(final_path, "utf8")).sort(), [
      "[6/5/24, 9:15:22 AM] Practice: Hello",
      "[6/6/24, 10:15:22 AM] Practice: Second message",
    ]);
  });
});

test("staged invalid upload fails without creating a source", async () => {
  await withServer(async ({ asUrl }) => {
    await registerConnector(asUrl, "google_maps");
    const cookie = await login(asUrl);

    const staged = await stageUpload(asUrl, cookie, "google-maps", "Timeline.json", '{"not":"timeline"}');
    const stagedBody = asBody(staged.body);
    assert.equal(staged.status, 202, staged.text);
    assert.equal(stagedBody.connection_id, null);

    assert.ok(stagedBody.artifact_id, "staged response must carry an artifact_id");
    const done = await waitForArtifact(asUrl, cookie, stagedBody.artifact_id, ["failed"]);
    assert.ok(done, "expected the artifact to reach a terminal status");
    const doneBody = asBody(done.body);
    assert.equal(done.status, 200, done.text);
    assert.equal(doneBody.status, "failed");
    assert.equal(doneBody.connection_id, null);
    assert.equal(doneBody.error?.code, "import_file_unsupported");

    const rowCount = (getDb().prepare("SELECT COUNT(*) AS count FROM connector_instances").get() as { count: number })
      .count;
    assert.equal(rowCount, 0, "invalid staged upload must not create a source");
    const batchCount = (getDb().prepare("SELECT COUNT(*) AS count FROM acquisition_batches").get() as { count: number })
      .count;
    assert.equal(batchCount, 0, "invalid staged upload must not create an acquisition batch");
  });
});

function startImport(asUrl: string, cookie: string, connectionId: string, setId?: string) {
  return fetchJson(`${asUrl}/_ref/connections/${connectionId}/run`, {
    body: JSON.stringify({ run_admission: "setup", import_set_id: setId }),
    headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: cookie },
    method: "POST",
  });
}

async function runTimelineImport(
  asUrl: string,
  cookie: string,
  connectionId: string,
  expected: "completed" | "failed",
  setId?: string
) {
  const run = await startImport(asUrl, cookie, connectionId, setId);
  assert.ok(run.resp.ok, run.text);
  const { run_id } = run.body as { run_id: string };
  assert.ok(run_id);
  const server = serversByAsUrl.get(asUrl);
  if (!server) throw new Error(`no active test server for ${asUrl}`);
  try {
    await withDeadline(server.controller.awaitRun(run_id), 10_000, `import run ${run_id} did not settle`);
  } catch (error) {
    if (!(error instanceof TestDeadlineError)) throw error;
    const last = await fetchJson(`${asUrl}/_ref/runs/${run_id}`, {
      headers: { Accept: "application/json", Cookie: cookie },
    }).catch(() => undefined);
    assert.fail(`Import did not finish: ${last?.text}`);
  }
  const last = await fetchJson(`${asUrl}/_ref/runs/${run_id}`, {
    headers: { Accept: "application/json", Cookie: cookie },
  });
  assert.equal(last.status, 200, last.text);
  const { status } = last.body as { status: string };
  assert.equal(status, expected, last.text);
  return run_id;
}

const timelineConnectorPath = () =>
  process.env.PDPP_REPRO_MAPS_ENTRYPOINT ??
  fileURLToPath(import.meta.resolve("@pdpp/polyfill-connectors/connectors/google_maps"));

test("a colliding viewing-history upload runs the newly uploaded file", async () => {
  await withServer(
    async ({ asUrl, tmp }) => {
      await registerConnector(asUrl, "netflix_export");
      const cookie = await login(asUrl);
      const file = "ViewingActivity.csv";
      const first = await stageUpload(asUrl, cookie, "netflix-export", file, "Title,Date\nEarlier story,2024-01-10");
      const firstId = asBody(first.body).artifact_id;
      assert.ok(firstId, first.text);
      const previous = asBody((await waitForArtifact(asUrl, cookie, firstId, ["staged"])).body);
      const connectionId = requireConnectionId(previous.connection_id);
      const binding = getDb()
        .prepare("SELECT source_binding_json FROM connector_instances WHERE connector_instance_id = ?")
        .get(connectionId) as { source_binding_json: string };
      const legacyRoot = (JSON.parse(binding.source_binding_json) as { import_dir: string }).import_dir;
      const legacy = "Title,Date\nLegacy story,2023-04-30";
      await fsPromises.writeFile(join(legacyRoot, file), legacy);
      const contents = "Title,Date\nLater story,2024-01-20";
      const second = await stageUpload(asUrl, cookie, "netflix-export", file, contents, { connectionId });
      const secondId = asBody(second.body).artifact_id;
      assert.ok(secondId, second.text);
      const latest = asBody((await waitForArtifact(asUrl, cookie, secondId, ["staged"])).body);
      assert.ok(latest.batch_id);

      const third = await stageUpload(asUrl, cookie, "netflix-export", file, "Title,Date\nAnother story,2024-02-20", {
        connectionId,
      });
      const thirdId = asBody(third.body).artifact_id;
      assert.ok(thirdId);
      await waitForArtifact(asUrl, cookie, thirdId, ["staged"]);
      const runId = await runTimelineImport(asUrl, cookie, connectionId, "completed", latest.batch_id);

      const batches = getDb()
        .prepare(
          "SELECT uploaded_file_name, accepted_count FROM acquisition_batches WHERE connector_instance_id = ? ORDER BY created_at"
        )
        .all(connectionId);
      const records = getDb()
        .prepare("SELECT record_json FROM records WHERE connector_instance_id = ? ORDER BY id")
        .all(connectionId) as { record_json: string }[];
      const preview = await validateUpload(asUrl, cookie, "netflix-export", file, contents, { connectionId });
      assert.deepEqual(
        batches.map((row) => ({ ...row })),
        [
          { uploaded_file_name: file, accepted_count: 0 },
          { uploaded_file_name: file, accepted_count: 1 },
          { uploaded_file_name: file, accepted_count: 0 },
        ]
      );
      assert.equal(records.length, 1);
      assert.ok(records[0]?.record_json.includes("Later story"), JSON.stringify(records));
      assert.equal(asBody(preview.body).next_step?.kind, "show_status");
      assert.equal(readFileSync(join(legacyRoot, file), "utf8"), legacy);
      assert.ok(previous.batch_id);
      assert.deepEqual(readdirSync(join(tmp, "imports", "_sets", previous.batch_id)), [file]);
      const status = await fetchJson(`${asUrl}/_ref/connections/${connectionId}/setup-status?run_id=${runId}`, {
        headers: { Accept: "application/json", Cookie: cookie },
      });
      assert.equal(status.status, 200, status.text);
      assert.equal(
        (status.body as { import_receipt?: { batch_id?: string } }).import_receipt?.batch_id,
        latest.batch_id,
        status.text
      );
    },
    {
      connectorPathResolver: () =>
        process.env.PDPP_REPRO_NETFLIX_ENTRYPOINT ??
        fileURLToPath(import.meta.resolve("@pdpp/polyfill-connectors/connectors/netflix_export")),
    }
  );
});

test("a file that passed validation can be uploaded again after a failed sync", async () => {
  let connectorPath = "";
  await withServer(async ({ asUrl, tmp }) => {
    await registerConnector(asUrl, "google_maps");
    connectorPath = join(tmp, "failing-connector.mjs");
    await fsPromises.writeFile(connectorPath, `
      process.stdin.once("data", () => {
        console.log(JSON.stringify({ type: "DONE", status: "failed", records_emitted: 0 }));
        process.stdin.pause();
        process.exitCode = 1;
      });
    `
      );
      const cookie = await login(asUrl);
      const first = await stageUpload(asUrl, cookie, "google-maps");
      const firstId = asBody(first.body).artifact_id;
      assert.ok(firstId, first.text);
      const firstDone = asBody((await waitForArtifact(asUrl, cookie, firstId, ["staged"])).body);
      const connectionId = requireConnectionId(firstDone.connection_id);
      await runTimelineImport(asUrl, cookie, connectionId, "failed");
      const batch = () =>
        getDb()
          .prepare(
            "SELECT status, accepted_count FROM acquisition_batches WHERE connector_instance_id = ? ORDER BY created_at DESC LIMIT 1"
          )
          .get(connectionId);
      assert.deepEqual({ ...batch() }, { status: "validated", accepted_count: 0 });
      assert.ok(firstDone.batch_id);
      await cleanRetryableManualImportSets(systemScope("test"), join(tmp, "imports"));
      assert.equal(existsSync(join(tmp, "imports", "_sets", firstDone.batch_id)), false);

      const preview = await validateUpload(asUrl, cookie, "google-maps", "Timeline.json", VALID_TIMELINE_BODY, {
        connectionId,
      });
      assert.equal(asBody(preview.body).next_step?.kind, "confirm_import", preview.text);
      const replies = await Promise.all(
        Array.from({ length: 2 }, () =>
          stageUpload(asUrl, cookie, "google-maps", "Timeline.json", VALID_TIMELINE_BODY, { connectionId })
        )
      );
      const retries = await Promise.all(
        replies.map(async (reply) => {
          const id = asBody(reply.body).artifact_id;
          assert.ok(id);
          return asBody((await waitForArtifact(asUrl, cookie, id, ["staged", "duplicate"])).body);
        })
      );
      assert.deepEqual(retries.map((receipt) => receipt.status).sort(), ["duplicate", "staged"]);
      connectorPath = timelineConnectorPath();
      await runTimelineImport(asUrl, cookie, connectionId, "completed");
      assert.deepEqual({ ...batch() }, { status: "committed", accepted_count: 1 });
    },
    { connectorPathResolver: () => connectorPath }
  );
});

async function stagedSetFiles(
  asUrl: string,
  cookie: string,
  connectorId: string,
  files: readonly ZipEntry[],
  connectionId?: string
) {
  return Promise.all(
    files.map(async ({ name, data }) => {
      const staged = await stageUpload(asUrl, cookie, connectorId, name, data, {
        ...(connectionId ? { connectionId } : {}),
        deferPublication: true,
      });
      const id = asBody(staged.body).artifact_id;
      assert.ok(id, staged.text);
      await waitForArtifact(asUrl, cookie, id, ["staged", "failed"]);
      return id;
    })
  );
}

function finishSet(asUrl: string, cookie: string, connectorId: string, ids: string[], connectionId?: string) {
  const url = new URL(`/_ref/connectors/${connectorId}/manual-upload-set`, asUrl);
  if (connectionId) url.searchParams.set("connection_id", connectionId);
  return fetchJson(url, {
    body: JSON.stringify({ artifact_ids: ids }),
    headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: cookie },
    method: "POST",
  });
}

for (const route of [
  "manual-upload-staged-artifact",
  "manual-upload-validation-preview",
  "manual-upload-draft-connection",
]) {
  test(`expiry keeps an open ${route} file and removes abandoned staging`, async () => {
    await withServer(async ({ asUrl, tmp }) => {
      await registerConnector(asUrl, "google_maps");
      const cookie = await login(asUrl);
      const namespace = join(tmp, "imports", "_staging", "google-maps");
      const abandoned = join(namespace, "mua_abandoned");
      await fsPromises.mkdir(abandoned, { recursive: true });
      await fsPromises.writeFile(join(abandoned, "Timeline.json"), VALID_TIMELINE_BODY);

      let finish = () => undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Buffer.from(VALID_TIMELINE_BODY));
          // The server keeps its output stream open until the request body ends.
          finish = () => {
            controller.close();
            return undefined;
          };
        },
      });
      const previousMask = process.platform === "win32" ? null : process.umask(0);
      const stagedPath = waitForOpenStagingFile(namespace, VALID_TIMELINE_BODY);
      stagedPath.catch(() => undefined);
      const response = fetch(`${asUrl}/_ref/connectors/google-maps/${route}?file_name=Timeline.json`, {
        body,
        duplex: "half",
        headers: { "Content-Type": "application/vnd.pdpp.manual-upload", Cookie: cookie },
        method: "POST",
      } as RequestInit);
      let result: Response;
      try {
        const path = await stagedPath;
        assert.ok(path, "the server must start writing before the request ends");
        await cleanExpiredManualUploadStaging(
          systemScope("test"),
          join(tmp, "imports"),
          createSqliteManualUploadArtifactStore(),
          Date.now() + MANUAL_IMPORT_SET_TTL_MS + 1000
        );
        assert.equal(existsSync(abandoned), false);
        assert.equal(readFileSync(path, "utf8"), VALID_TIMELINE_BODY, "the live file must remain at its path");
        if (previousMask !== null) {
          assert.equal((await fsPromises.stat(path)).mode & 0o777, 0o600);
          assert.equal((await fsPromises.stat(dirname(path))).mode & 0o777, 0o700);
        }
      } finally {
        if (previousMask !== null) process.umask(previousMask);
        finish();
        result = await response;
      }
      assert.equal(result.ok, true, await result.text());
    });
  });
}

test("abandoned and rejected sets release their uploaded bytes", async () => {
  await withServer(async ({ asUrl, tmp }) => {
    await registerConnector(asUrl, "google_maps");
    const cookie = await login(asUrl);
    const [valid, invalid] = await stagedSetFiles(asUrl, cookie, "google-maps", [
      { name: "Timeline.json", data: VALID_TIMELINE_BODY },
      { name: "Records.json", data: '{"not":"timeline"}' },
    ]);
    assert.ok(valid && invalid);
    const root = join(tmp, "imports");
    const bytes = (id: string) => join(root, "_staging", "google-maps", id);
    assert.ok(existsSync(bytes(valid)));
    assert.equal((await finishSet(asUrl, cookie, "google-maps", [valid, invalid])).status, 400);
    assert.equal(existsSync(bytes(valid)), false);
    assert.equal(existsSync(bytes(invalid)), false);

    const [abandoned, inUse] = await stagedSetFiles(asUrl, cookie, "google-maps", [
      { name: "Timeline.json", data: VALID_TIMELINE_BODY },
      { name: "Records.json", data: VALID_TIMELINE_BODY },
    ]);
    assert.ok(abandoned && inUse && existsSync(bytes(abandoned)));
    const store = createSqliteManualUploadArtifactStore();
    const old = new Date(Date.now() - MANUAL_IMPORT_SET_TTL_MS - 1000);
    await fsPromises.utimes(bytes(abandoned), old, old);
    await cleanExpiredManualUploadStaging(systemScope("test"), root, store);
    assert.ok(existsSync(bytes(abandoned)), "a recent deferred receipt holds older staged bytes");

    assert.ok(store.claimStagedForSet(inUse, "live-finalizer"));
    const held = await fsPromises.open(join(bytes(inUse), "Records.json"), "r");
    try {
      await cleanExpiredManualUploadStaging(systemScope("test"), root, store, Date.now() + MANUAL_IMPORT_SET_TTL_MS + 1000);
      assert.equal(existsSync(bytes(abandoned)), false);
      assert.equal(store.get(abandoned)?.status, "failed");
      assert.equal(store.claimStagedForSet(abandoned, "late-finalizer"), false);
      assert.equal(readFileSync(join(bytes(inUse), "Records.json"), "utf8"), VALID_TIMELINE_BODY);
      assert.equal(store.get(inUse)?.status, "validating");
    } finally {
      await held.close();
    }

    const receipt = asBody((await createDraft(asUrl, cookie, "google-maps")).body);
    assert.ok(receipt.batch_id);
    const published = join(root, "_sets", receipt.batch_id);
    assert.ok(existsSync(published));
    await cleanRetryableManualImportSets(systemScope("test"), root, new Date(Date.now() + MANUAL_IMPORT_SET_TTL_MS + 1000).toISOString());
    assert.equal(existsSync(published), false);
  });
});

test("a direct request cannot publish two files for one import", async () => {
  await withServer(async ({ asUrl }) => {
    await registerConnector(asUrl, "strava");
    const cookie = await login(asUrl);
    const ids = await stagedSetFiles(asUrl, cookie, "strava", [
      { name: "activities.csv", data: STRAVA_ROWS },
      { name: "older.csv", data: STRAVA_ROWS.replaceAll("2026", "2025") },
    ]);
    const result = await finishSet(asUrl, cookie, "strava", ids);
    assert.equal(result.status, 400, result.text);
    assert.match(asBody(result.body).error?.message ?? "", /Strava takes one export file at a time/);
    assert.equal(getDb().prepare("SELECT COUNT(*) AS count FROM manual_import_sets").get()?.count, 0);
  });
});

test("an older export imports despite a saved incremental checkpoint", async () => {
  await withServer(async ({ asUrl }) => {
    await registerConnector(asUrl, "strava");
    const cookie = await login(asUrl);
    const first = await createDraft(asUrl, cookie, "strava", "activities.csv", STRAVA_ROWS);
    assert.equal(first.status, 201, first.text);
    const { connection_id, batch_id } = asBody(first.body);
    const id = requireConnectionId(connection_id);
    await runTimelineImport(asUrl, cookie, id, "completed", batch_id);
    const checkpoint = JSON.stringify({ last_start_time: "2026-11-30T00:00:00Z" });
    getDb().prepare(`INSERT INTO connector_state(connector_id, connector_instance_id, stream, state_json)
      VALUES ('strava', ?, 'activities', ?) ON CONFLICT(connector_instance_id, stream)
      DO UPDATE SET state_json = excluded.state_json`).run(id, checkpoint);
    const older = STRAVA_ROWS.replaceAll("2026", "2025").replace("1001", "3001").replace("1002", "3002");
    const next = await createDraft(asUrl, cookie, "strava", "activities.csv", older, { connectionId: id });
    assert.equal(next.status, 201, next.text);
    const nextId = asBody(next.body).batch_id;
    await runTimelineImport(asUrl, cookie, id, "completed", nextId);
    assert.equal(getDb().prepare("SELECT accepted_count FROM acquisition_batches WHERE batch_id = ?").get(nextId)?.accepted_count, 2);
    assert.equal(getDb().prepare("SELECT state_json FROM connector_state WHERE connector_instance_id = ? AND stream = 'activities'").get(id)?.state_json, checkpoint);
  }, { connectorPathResolver: () => process.env.PDPP_REPRO_STRAVA_ENTRYPOINT ??
    fileURLToPath(import.meta.resolve("@pdpp/polyfill-connectors/connectors/strava")) });
});

// A file-only source whose records name a parent record. Its stand-in connector knows a chat again by the lines two
// exports share, and only from the position it saved: the writers of a chat change, and two chats can have the same ones.
const CHAT_MEMORY_CONNECTOR = `
import { createHash } from "node:crypto";
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const at = new Date().toISOString();
process.stdin.once("data", (line) => {
  const start = JSON.parse(line);
  const dir = process.env.WHATSAPP_EXPORT_DIR;
  appendFileSync(new URL("starts.jsonl", import.meta.url), JSON.stringify({ mode: start.collection_mode, state: start.state ?? null }) + "\\n");
  const chats = structuredClone(start.state?.messages?.chats ?? []);
  let sent = 0;
  let broken = false;
  for (const file of readdirSync(dir)) {
    const lines = readFileSync(join(dir, file), "utf8").split("\\n").filter(Boolean);
    const writers = [...new Set(lines.map((text) => text.split("] ")[1].split(":")[0]))].sort().join();
    let chat = chats.find((known) => known.lines.some((text) => lines.includes(text)));
    if (!chat) {
      const same = chats.filter((known) => known.writers === writers).length;
      chat = { id: createHash("sha256").update(writers + (same || "")).digest("hex").slice(0, 12), lines: [], writers };
      chats.push(chat);
    }
    chat.lines = [...new Set([...chat.lines, ...lines])];
    send({ type: "RECORD", stream: "chats", key: chat.id, data: { id: chat.id, title: file }, emitted_at: at });
    for (const text of lines) {
      const id = chat.id + createHash("sha256").update(text).digest("hex").slice(0, 12);
      send({ type: "RECORD", stream: "messages", key: id, data: { id, chat_id: chat.id, content: text, sent_at: at }, emitted_at: at });
      sent += 1;
      broken ||= text.includes("the file breaks off here");
      if (broken) break;
    }
  }
  send({ type: "STATE", stream: "messages", cursor: { chats } });
  send({ type: "DONE", status: broken ? "failed" : "succeeded", records_emitted: sent + 1, ...(broken ? { error: { code: "stand_in_failed", message: "broken", retryable: false } } : {}) });
  process.stdin.pause();
  process.exitCode = broken ? 1 : 0;
});
`;

type ChatManifest = {
  setup: Record<string, unknown>;
  streams: { name: string; relationships?: unknown[]; semantics: string }[];
};

/** One source of chat exports on the real server. `change` edits its manifest before it is registered. */
async function withChatSource(
  fn: (source: {
    asUrl: string;
    chats: () => { messages: string[] }[];
    connectionId: () => string;
    importChat: (name: string, lines: readonly string[], expected?: "completed" | "failed") => Promise<void>;
    readAgain: () => Promise<void>;
    position: () => string | null;
    starts: () => { mode: string; state: Record<string, unknown> | null }[];
  }) => Promise<void>,
  change: (manifest: ChatManifest) => void = () => undefined
): Promise<void> {
  let connectorPath = "";
  await withServer(
    async ({ asUrl, tmp }) => {
      connectorPath = process.env.PDPP_REPRO_WHATSAPP_ENTRYPOINT ?? join(tmp, "chat-memory.mjs");
      await fsPromises.writeFile(join(tmp, "chat-memory.mjs"), CHAT_MEMORY_CONNECTOR);
      const manifest = structuredClone(loadManifest("whatsapp")) as ChatManifest;
      for (const stream of manifest.streams) stream.semantics = "mutable_state";
      change(manifest);
      const registered = await fetchJson(`${asUrl}/connectors`, {
        body: JSON.stringify(manifest),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(registered.status, 201, registered.text);
      const cookie = await login(asUrl);
      let id = "";
      const live = (stream: string) =>
        (getDb()
          .prepare("SELECT record_json FROM records WHERE connector_instance_id = ? AND stream = ? AND deleted = 0 ORDER BY id")
          .all(id, stream) as { record_json: string }[]).map((row) => JSON.parse(row.record_json) as Record<string, string>);
      await fn({
        asUrl,
        chats: () => {
          const messages = live("messages");
          return live("chats").map((chat) => ({
            messages: messages.filter((message) => message.chat_id === chat.id).map((message) => message.content!.split(": ").at(-1)!).sort(),
          }));
        },
        connectionId: () => id,
        importChat: async (name, lines, expected = "completed") => {
          const upload = await createDraft(asUrl, cookie, "whatsapp", `WhatsApp Chat - ${name}.txt`, lines.join("\n"), id ? { connectionId: id } : {});
          assert.equal(upload.status, 201, upload.text);
          const { batch_id, connection_id } = asBody(upload.body);
          id ||= requireConnectionId(connection_id);
          await runTimelineImport(asUrl, cookie, id, expected, batch_id);
        },
        position: () =>
          (getDb().prepare("SELECT state_json FROM connector_state WHERE connector_instance_id = ? AND stream = 'messages'").get(id) as
            | { state_json: string }
            | undefined)?.state_json ?? null,
        readAgain: async () => {
          await runTimelineImport(asUrl, cookie, id, "completed");
        },
        starts: () =>
          readFileSync(join(tmp, "starts.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { mode: string; state: Record<string, unknown> | null }),
      });
    },
    { connectorPathResolver: () => connectorPath }
  );
}

const chatLine = (day: number, writer: string, text: string) => `[6/${day}/24, 9:15:22 AM] ${writer}: ${text}`;
const GROUP = [
  chatLine(20, "Ana", "Shall we walk on Sunday"),
  chatLine(21, "Ben", "Yes, from the old bridge"),
  chatLine(22, "Ana", "Bring the blue map"),
  chatLine(23, "Ben", "And some bread"),
];
const GROUP_LATER = [...GROUP, chatLine(24, "Cleo", "I am new here"), chatLine(25, "Ana", "Welcome Cleo")];
const textsOf = (lines: readonly string[]) => lines.map((line) => line.split(": ").at(-1)!).sort();

test("a newer export of a group in which one more person wrote adds only its new messages", async () => {
  await withChatSource(async ({ chats, importChat }) => {
    await importChat("Walks", GROUP);
    await importChat("Walks later", GROUP_LATER);
    assert.deepEqual(chats(), [{ messages: textsOf(GROUP_LATER) }]);
    // An older export after the newer one takes nothing away.
    await importChat("Walks older", GROUP.slice(0, 3));
    assert.deepEqual(chats(), [{ messages: textsOf(GROUP_LATER) }]);
  });
});

test("two chats with the same writers, imported one after the other, stay two chats", async () => {
  await withChatSource(async ({ chats, importChat }) => {
    const other = [
      chatLine(20, "Ana", "The invoice is ready"),
      chatLine(21, "Ben", "Thanks, I will pay it"),
      chatLine(22, "Ana", "No hurry at all"),
      chatLine(23, "Ben", "Done this morning"),
    ];
    await importChat("Walks", GROUP);
    await importChat("Invoices", other);
    const byFirst = (a: { messages: string[] }, b: { messages: string[] }) => a.messages[0]!.localeCompare(b.messages[0]!);
    assert.deepEqual(chats().sort(byFirst), [{ messages: textsOf(GROUP) }, { messages: textsOf(other) }].sort(byFirst));
  });
});

test("reading the files again teaches a source imported before which chat is which", async () => {
  await withChatSource(async ({ chats, connectionId, importChat, position, readAgain }) => {
    await importChat("Walks", GROUP);
    // Earlier versions saved no position for an import.
    getDb().prepare("DELETE FROM connector_state WHERE connector_instance_id = ?").run(connectionId());
    await readAgain();
    assert.ok(position());
    await importChat("Walks later", GROUP_LATER);
    assert.deepEqual(chats(), [{ messages: textsOf(GROUP_LATER) }]);
  });
});

const withStandInOnly = { skip: process.env.PDPP_REPRO_WHATSAPP_ENTRYPOINT ? "reads what the stand-in connector was given" : false };

test("an import that fails half-way leaves the position where the last good import put it", withStandInOnly, async () => {
  await withChatSource(async ({ chats, importChat, position, starts }) => {
    await importChat("Walks", GROUP);
    const saved = position();
    assert.ok(saved);
    const cut = [...GROUP_LATER.slice(0, 5), chatLine(25, "Dora", "the file breaks off here"), chatLine(26, "Ana", "Never stored")];
    await importChat("Walks cut", cut, "failed");
    assert.equal(position(), saved);
    await importChat("Walks later", GROUP_LATER);
    assert.deepEqual(starts().map(({ mode, state }) => [mode, state?.messages ? JSON.stringify(state.messages) : null]), [
      ["full_refresh", null],
      ["full_refresh", saved],
      ["full_refresh", saved],
    ]);
    assert.equal(chats().length, 1);
  });
});

test("an import into a source whose records were all deleted starts as the first one did", withStandInOnly, async () => {
  await withChatSource(async ({ connectionId, importChat, starts }) => {
    await importChat("Walks", GROUP);
    getDb().prepare("UPDATE records SET deleted = TRUE WHERE connector_instance_id = ?").run(connectionId());
    await importChat("Walks", GROUP);
    assert.deepEqual(starts().map(({ state }) => state?.messages ?? null), [null, null]);
  });
});

for (const [what, change, schedule] of [
  ["also signs in", (manifest: ChatManifest) => {
    manifest.setup.credential_capture = {
      fields: [{ env: ["STAND_IN_KEY"], label: "Key", name: "secret", required: true, secret: true, type: "password" }],
      kind: "api_key", label: "Key", required: false,
    };
  }, false],
  ["may skip by date, because its records never change", (manifest: ChatManifest) => {
    manifest.streams.find(({ name }) => name === "messages")!.semantics = "append_only";
  }, false],
  ["syncs on a schedule", () => undefined, true],
] as const) {
  test(`an import neither sends nor replaces the position of a source that ${what}`, withStandInOnly, async () => {
    await withChatSource(async ({ connectionId, importChat, position, starts }) => {
      await importChat("Walks", GROUP);
      const own = JSON.stringify({ chats: [], own: "sync" });
      getDb().prepare(`INSERT INTO connector_state(connector_id, connector_instance_id, stream, state_json)
        VALUES ('whatsapp', ?, 'messages', ?) ON CONFLICT(connector_instance_id, stream)
        DO UPDATE SET state_json = excluded.state_json`).run(connectionId(), own);
      if (schedule) await seedEnabledSchedule(createSqliteSchedulerStore(), "whatsapp", connectionId());
      await importChat("Walks later", GROUP_LATER);
      assert.equal(starts().at(-1)?.state?.messages ?? null, null);
      assert.equal(position(), own);
    }, change);
  });
}

test("a file whose upload DataConnect's end cut short can be uploaded again after the next start", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-cut-upload-"));
  const dbPath = join(dir, "pdpp.sqlite");
  const fileName = "WhatsApp Chat - Walks later.txt";
  const content = GROUP_LATER.join("\n");
  let connectionId = "";
  let setId: string | null = null;
  try {
    await withServer(async ({ asUrl }) => {
      const registered = await fetchJson(`${asUrl}/connectors`, {
        body: JSON.stringify(loadManifest("whatsapp")),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(registered.status, 201, registered.text);
      const first = await createDraft(asUrl, await login(asUrl), "whatsapp", "WhatsApp Chat - Walks.txt", GROUP.join("\n"));
      connectionId = requireConnectionId(asBody(first.body).connection_id);
      // What is left when DataConnect ends after it claimed the file and before it added it to the source.
      setId = await claimManualImportSet(personScopeFromCheckedSubject(OWNER_SUBJECT_ID, "owner_session"), {
        connectorId: "whatsapp",
        hash: manualImportSetHash([[fileName, createHash("sha256").update(content).digest("hex")]]),
        targetConnectionId: connectionId,
      });
      assert.ok(setId);
    }, { dbPath });
    await withServer(async ({ asUrl }) => {
      const again = await createDraft(asUrl, await login(asUrl), "whatsapp", fileName, content, { connectionId });
      assert.equal(again.status, 201, again.text);
      const { batch_id } = asBody(again.body);
      assert.notEqual(batch_id, setId);
      assert.deepEqual(
        getDb().prepare("SELECT set_id FROM manual_import_sets WHERE released = 0 AND connection_id = ? ORDER BY rowid DESC LIMIT 1").all(connectionId),
        [{ set_id: batch_id }]
      );
    }, { dbPath });
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("only a source that nothing but imports can move keeps one position for its imports", () => {
  const manifest = {
    runtime_requirements: { bindings: { filesystem: { required: true }, network: { required: false } } },
    setup: { modality: "manual_or_upload" },
    streams: [
      { name: "chats", semantics: "mutable_state" },
      { name: "messages", relationships: [{ name: "chat" }], semantics: "mutable_state" },
    ],
  };
  const withBindings = (bindings: object) => ({ ...manifest, runtime_requirements: { bindings } });
  assert.equal(importsShareOnePosition(manifest), true);
  for (const [why, other] of Object.entries({
    "opens a browser": withBindings({ browser: { required: false } }),
    "needs the network": withBindings({ network: { required: true } }),
    "needs the network, without saying more": withBindings({ network: {} }),
    "is set up in another way": { ...manifest, setup: { modality: "browser_session" } },
    "has no record that names a parent": { ...manifest, streams: manifest.streams.slice(0, 1) },
    "has a stream that only grows": {
      ...manifest,
      streams: [...manifest.streams, { name: "calls", semantics: "append_only" }],
    },
    "declares no streams": { ...manifest, streams: undefined },
  })) {
    assert.equal(importsShareOnePosition(other), false, why);
  }
});

const fitbitEntrypoint = process.env.PDPP_REPRO_FITBIT_ENTRYPOINT;
test("Fitbit multipart publication is refused and a scores-only export stays retryable", {
  skip: !fitbitEntrypoint && "Set PDPP_REPRO_FITBIT_ENTRYPOINT to the pinned Fitbit collection profile",
}, async () => {
  await withServer(
    async ({ asUrl, tmp }) => {
      await registerConnector(asUrl, "fitbit");
      const cookie = await login(asUrl);
      const logs = {
        name: "takeout-20260920T081500Z-1-001.zip",
        data: makeStoredZip([
          {
            name: "Takeout/Fitbit/Global Export Data/sleep-2026-03-14.json",
            data: JSON.stringify([
              {
                logId: 31000000001,
                dateOfSleep: "2026-03-14",
                startTime: "2026-03-13T22:47:30.000",
                endTime: "2026-03-14T06:31:30.000",
                duration: 27840000,
                minutesAsleep: 402,
                minutesAwake: 62,
                timeInBed: 464,
                type: "stages",
                mainSleep: true,
              },
            ]),
          },
        ]),
      };
      const scores = {
        name: "takeout-20260920T081500Z-1-002.zip",
        data: makeStoredZip([
          {
            name: "Takeout/Fitbit/Sleep Score/sleep_score.csv",
            data: `sleep_log_entry_id,timestamp,overall_score
31000000001,2026-03-14T06:31:30Z,81
`,
          },
        ]),
      };
      const staged = await stagedSetFiles(asUrl, cookie, "fitbit", [logs, scores]);
      const joined = await finishSet(asUrl, cookie, "fitbit", staged);
      assert.equal(joined.status, 400, joined.text);
      assert.match(joined.text, /takes one export file at a time/);
      assert.equal(getDb().prepare("SELECT COUNT(*) AS count FROM manual_import_sets").get()?.count, 0);

      const empty = await createDraft(asUrl, cookie, "fitbit", scores.name, scores.data);
      const emptySet = asBody(empty.body);
      assert.ok(emptySet.batch_id);
      await runTimelineImport(
        asUrl,
        cookie,
        requireConnectionId(emptySet.connection_id),
        "completed",
        emptySet.batch_id
      );
      await cleanRetryableManualImportSets(systemScope("test"), join(tmp, "imports"));
      assert.equal(existsSync(join(tmp, "imports", "_sets", emptySet.batch_id)), false);
      const preview = await validateUpload(asUrl, cookie, "fitbit", scores.name, scores.data);
      assert.equal(asBody(preview.body).next_step?.kind, "confirm_import");
      const retry = await createDraft(asUrl, cookie, "fitbit", scores.name, scores.data);
      assert.equal(retry.status, 201, retry.text);
    },
    { connectorPathResolver: () => fitbitEntrypoint! }
  );
});

test("staged duplicate upload to a selected source points at its existing receipt", async () => {
  await withServer(async ({ asUrl }) => {
    await registerConnector(asUrl, "google_maps");
    const cookie = await login(asUrl);

    const first = await stageUpload(asUrl, cookie, "google-maps");
    const firstBody = asBody(first.body);
    assert.ok(firstBody.artifact_id, "first staged upload must carry an artifact_id");
    const firstDone = await waitForArtifact(asUrl, cookie, firstBody.artifact_id, ["staged"]);
    assert.ok(firstDone, "expected the first artifact to reach a terminal status");
    const firstDoneBody = asBody(firstDone.body);
    assert.equal(firstDoneBody.status, "staged");
    // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
    assert.match(firstDoneBody.connection_id ?? "", /^cin_/);

    await runTimelineImport(asUrl, cookie, requireConnectionId(firstDoneBody.connection_id), "completed");

    const second = await stageUpload(asUrl, cookie, "google-maps", "Timeline.json", VALID_TIMELINE_BODY, {
      connectionId: requireConnectionId(firstDoneBody.connection_id),
    });
    const secondBody = asBody(second.body);
    assert.equal(second.status, 202, second.text);
    assert.equal(secondBody.connection_id, firstDoneBody.connection_id);
    assert.ok(secondBody.artifact_id, "second staged upload must carry an artifact_id");
    const secondDone = await waitForArtifact(asUrl, cookie, secondBody.artifact_id, ["duplicate"]);
    assert.ok(secondDone, "expected the second artifact to reach a terminal status");
    const secondDoneBody = asBody(secondDone.body);
    assert.equal(secondDone.status, 200, secondDone.text);
    assert.equal(secondDoneBody.status, "duplicate");
    assert.equal(secondDoneBody.error?.already_imported, true);
    assert.equal(secondDoneBody.connection_id, firstDoneBody.connection_id);
    assert.equal(secondDoneBody.next_step?.kind, "show_status");

    const rowCount = (getDb().prepare("SELECT COUNT(*) AS count FROM connector_instances").get() as { count: number })
      .count;
    assert.equal(rowCount, 1, "duplicate staged upload must not create a second source");
    const batchCount = (getDb().prepare("SELECT COUNT(*) AS count FROM acquisition_batches").get() as { count: number })
      .count;
    assert.equal(batchCount, 1, "duplicate staged upload must reuse the existing acquisition batch");
  }, { connectorPathResolver: timelineConnectorPath });
});

for (const backend of ["sqlite", "postgres"] as const) {
  const skip = backend === "postgres" && !configuredPostgresTestUrl ? "PDPP_TEST_POSTGRES_URL unset" : false;
  async function withReceiptServer(fn: Parameters<typeof withServer>[0]) {
    if (backend === "sqlite") {
      await withServer(fn, { connectorPathResolver: timelineConnectorPath });
      return;
    }
    await withTemporaryPostgresDatabase({
      connectionString: configuredPostgresTestUrl!,
      databaseName: `pdpp_test_upload_receipt_${process.pid}_${Date.now()}`,
      closeConnections: closePostgresStorage,
    }, async databaseUrl => {
      await withServer(fn, { connectorPathResolver: timelineConnectorPath, storageBackend: backend, databaseUrl });
    });
  }

  test(`${backend}: concurrent finalization of one staged upload starts one run, scoped to its source`, { skip }, async () => {
    await withReceiptServer(
      async ({ asUrl, tmp }) => {
        await registerConnector(asUrl, "google_maps");
        const cookie = await login(asUrl);
        const files = [{ name: "Timeline.json", data: VALID_TIMELINE_BODY }];
        const artifacts = await stagedSetFiles(asUrl, cookie, "google-maps", files);
        const replies = await Promise.all([
          finishSet(asUrl, cookie, "google-maps", artifacts),
          finishSet(asUrl, cookie, "google-maps", artifacts),
        ]);
        const winner = replies.find((reply) => reply.status === 201);
        assert.ok(winner, JSON.stringify(replies.map(({ text }) => text)));
        assert.equal(replies.filter((reply) => reply.status === 201).length, 1);
        const other = replies.find((reply) => reply !== winner);
        assert.ok(other && (other.status === 409 || other.status === 404), other?.text ?? "Missing replay response");
        const { import_set_id: setId, connection_id: connectionId } = asBody(winner.body);
        assert.ok(setId && connectionId);
        assert.deepEqual(readdirSync(join(tmp, "imports", "_sets", setId)), ["Timeline.json"]);

        const unrelated = await createDraft(asUrl, cookie, "google-maps", "Records.json", VALID_TIMELINE_BODY);
        const unrelatedId = requireConnectionId(asBody(unrelated.body).connection_id);
        assert.equal((await startImport(asUrl, cookie, unrelatedId, setId)).status, 404);
        const runs = await Promise.all([
          startImport(asUrl, cookie, connectionId, setId),
          startImport(asUrl, cookie, connectionId, setId),
        ]);
        assert.ok(
          runs.every((reply) => reply.status === 202),
          JSON.stringify(runs.map(({ text }) => text))
        );
        assert.equal(new Set(runs.map(({ body }) => (body as { run_id: string }).run_id)).size, 1);
        await runTimelineImport(asUrl, cookie, connectionId, "completed", setId);
        const sql = "SELECT accepted_count FROM acquisition_batches WHERE batch_id = ";
        const result = backend === "postgres"
          ? (await postgresQuery(`${sql}$1`, [setId])).rows[0]
          : getDb().prepare(`${sql}?`).get(setId);
        assert.ok(Number(result?.accepted_count) > 0);
      }
    );
  });

  test(`${backend}: creating two sources from the same export saves records in both`, { skip }, async () => {
    await withReceiptServer(async ({ asUrl }) => {
      await registerConnector(asUrl, "google_maps");
      const cookie = await login(asUrl);
      const first = await createDraft(asUrl, cookie, "google-maps");
      assert.equal(first.status, 201, first.text);
      const firstId = requireConnectionId(asBody(first.body).connection_id);
      await runTimelineImport(asUrl, cookie, firstId, "completed");

      const second = await createDraft(asUrl, cookie, "google-maps");
      assert.equal(second.status, 201, second.text);
      const secondId = requireConnectionId(asBody(second.body).connection_id);
      assert.notEqual(secondId, firstId);
      await runTimelineImport(asUrl, cookie, secondId, "completed");

      const sql = "SELECT connector_instance_id FROM records WHERE NOT deleted ORDER BY connector_instance_id";
      const records = backend === "postgres" ? (await postgresQuery(sql)).rows : getDb().prepare(sql).all();
      assert.deepEqual(records, [firstId, secondId].sort().map(id => ({ connector_instance_id: id })));
    });
  });

  test(`${backend}: two concurrent create-new uploads get distinct claims, sources, and records`, { skip }, async () => {
    await withReceiptServer(async ({ asUrl }) => {
      await registerConnector(asUrl, "google_maps");
      const cookie = await login(asUrl);
      const results = await Promise.all([
        stageUpload(asUrl, cookie, "google-maps"),
        stageUpload(asUrl, cookie, "google-maps"),
      ]);
      const receipts = await Promise.all(results.map(async result => {
        const artifactId = asBody(result.body).artifact_id;
        assert.ok(artifactId, result.text);
        return asBody((await waitForArtifact(asUrl, cookie, artifactId, ["staged", "duplicate"])).body);
      }));
      assert.ok(receipts.every(receipt => receipt.status === "staged"));
      assert.equal(new Set(receipts.map(receipt => receipt.batch_id)).size, 2);
      const ids = receipts.map(receipt => requireConnectionId(receipt.connection_id)).sort();
      assert.equal(new Set(ids).size, 2);
      await Promise.all(receipts.map(receipt =>
        runTimelineImport(asUrl, cookie, requireConnectionId(receipt.connection_id), "completed", receipt.batch_id)
      ));
      const sql = "SELECT connector_instance_id FROM records WHERE NOT deleted ORDER BY connector_instance_id";
      const records = backend === "postgres" ? (await postgresQuery(sql)).rows : getDb().prepare(sql).all();
      assert.deepEqual(records, ids.map(id => ({ connector_instance_id: id })));
    });
  });

  test(`${backend}: the same export can be imported into two selected sources`, { skip }, async () => {
    await withReceiptServer(async ({ asUrl }) => {
      await registerConnector(asUrl, "google_maps");
      const cookie = await login(asUrl);
      const first = await createDraft(asUrl, cookie, "google-maps");
      const firstId = requireConnectionId(asBody(first.body).connection_id);
      await runTimelineImport(asUrl, cookie, firstId, "completed");
      const second = await createDraft(asUrl, cookie, "google-maps", "Records.json");
      const secondId = requireConnectionId(asBody(second.body).connection_id);

      const preview = await validateUpload(asUrl, cookie, "google-maps", "Timeline.json", VALID_TIMELINE_BODY, {
        connectionId: secondId,
      });
      assert.equal(asBody(preview.body).duplicate, null);
      const selected = await createDraft(asUrl, cookie, "google-maps", "Timeline.json", VALID_TIMELINE_BODY, {
        connectionId: secondId,
      });
      assert.equal(selected.status, 201, selected.text);
      assert.equal(asBody(selected.body).connection_id, secondId);
      await runTimelineImport(asUrl, cookie, secondId, "completed", asBody(selected.body).batch_id);

      for (const connectionId of [firstId, secondId]) {
        const repeated = await createDraft(asUrl, cookie, "google-maps", "Timeline.json", VALID_TIMELINE_BODY, {
          connectionId,
        });
        assert.equal(repeated.status, 200, repeated.text);
        assert.equal(asBody(repeated.body).connection_id, connectionId);
        assert.equal(asBody(repeated.body).validation?.status, "duplicate");
      }
    });
  });

  for (const choice of ["keep records", "delete records"]) {
    test(`${backend}: the same export can be imported after removing a source and choosing to ${choice}`, { skip }, async () => {
      await withReceiptServer(async ({ asUrl }) => {
        await registerConnector(asUrl, "google_maps");
        const cookie = await login(asUrl);
        const firstId = requireConnectionId(asBody((await createDraft(asUrl, cookie, "google-maps")).body).connection_id);
        await runTimelineImport(asUrl, cookie, firstId, "completed");

        const keep = choice === "keep records";
        const removed = await fetchJson(`${asUrl}/_ref/connections/${firstId}${keep ? "/revoke" : ""}`, {
          headers: { Accept: "application/json", Cookie: cookie },
          method: keep ? "POST" : "DELETE",
        });
        assert.equal(removed.status, 200, removed.text);
        const repeated = await createDraft(asUrl, cookie, "google-maps");
        assert.equal(repeated.status, 201, repeated.text);
        const newId = requireConnectionId(asBody(repeated.body).connection_id);
        assert.notEqual(newId, firstId);
        await runTimelineImport(asUrl, cookie, newId, "completed");
      });
    });
  }

  test(`${backend}: a receipt with no remaining records does not block an import`, { skip }, async () => {
    await withReceiptServer(async ({ asUrl }) => {
      await registerConnector(asUrl, "google_maps");
      const cookie = await login(asUrl);
      const firstId = requireConnectionId(asBody((await createDraft(asUrl, cookie, "google-maps")).body).connection_id);
      await runTimelineImport(asUrl, cookie, firstId, "completed");

      const sql = "UPDATE records SET deleted = TRUE WHERE connector_instance_id = ";
      if (backend === "postgres") await postgresQuery(`${sql}$1`, [firstId]);
      else getDb().prepare(`${sql}?`).run(firstId);

      const upload = await createDraft(asUrl, cookie, "google-maps", "Timeline.json", VALID_TIMELINE_BODY, {
        connectionId: firstId,
      });
      assert.equal(upload.status, 201, upload.text);
      assert.equal(asBody(upload.body).connection_id, firstId);
    });
  });
}

test("repeated owner artifact returns the selected source receipt", async () => {
  await withServer(async ({ asUrl }) => {
    await registerConnector(asUrl, "google_maps");
    const cookie = await login(asUrl);
    const first = await createDraft(asUrl, cookie, "google-maps");
    const firstBody = asBody(first.body);
    assert.equal(first.status, 201, first.text);

    await runTimelineImport(asUrl, cookie, requireConnectionId(firstBody.connection_id), "completed");

    const options = { connectionId: requireConnectionId(firstBody.connection_id) };
    const second = await createDraft(asUrl, cookie, "google-maps", "Timeline.json", VALID_TIMELINE_BODY, options);
    const secondBody = asBody(second.body);
    assert.equal(second.status, 200, second.text);
    assert.equal(secondBody.object, "manual_upload_known_artifact");
    assert.equal(secondBody.connection_id, firstBody.connection_id);
    assert.equal(secondBody.next_step?.kind, "show_status");
    assert.equal(secondBody.validation?.status, "duplicate");

    const rowCount = (getDb().prepare("SELECT COUNT(*) AS count FROM connector_instances").get() as { count: number })
      .count;
    assert.equal(rowCount, 1, "duplicate artifact must not create a second draft connection");
    const batchCount = (getDb().prepare("SELECT COUNT(*) AS count FROM acquisition_batches").get() as { count: number })
      .count;
    assert.equal(batchCount, 1, "duplicate artifact must reuse the existing acquisition batch");

    const previewNew = await validateUpload(asUrl, cookie, "google-maps");
    assert.equal(asBody(previewNew.body).duplicate, null);
    const previewDuplicate = await validateUpload(asUrl, cookie, "google-maps", "Timeline.json", VALID_TIMELINE_BODY, options);
    const previewDuplicateBody = asBody(previewDuplicate.body);
    assert.equal(previewDuplicate.status, 200, previewDuplicate.text);
    assert.equal(previewDuplicateBody.object, "manual_upload_validation_preview");
    assert.equal(previewDuplicateBody.validation?.status, "duplicate");
    assert.equal(previewDuplicateBody.duplicate?.connection_id, firstBody.connection_id);
    assert.equal(previewDuplicateBody.next_step?.kind, "show_status");
  }, { connectorPathResolver: timelineConnectorPath });
});

test("WhatsApp chat export is manifest-driven and accepts owner .txt artifacts", async () => {
  await withServer(async ({ asUrl }) => {
    await registerConnector(asUrl, "whatsapp");
    const cookie = await login(asUrl);

    const setup = await getSetup(asUrl, cookie, "whatsapp");
    const setupBody = asBody(setup.body);
    assert.equal(setup.status, 200, setup.text);
    assert.deepEqual(setupBody.accepted_file_extensions, [".txt", ".zip"]);
    // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
    assert.ok(setupBody.validation_expectations?.some((item) => /messages/i.test(item)));

    const created = await createDraft(
      asUrl,
      cookie,
      "whatsapp",
      "WhatsApp Chat - Ghazal.txt",
      "[6/5/24, 9:15:22 AM] Alice: Hello\n[6/5/24, 9:16:00 AM] Bob: <Media omitted>"
    );
    const createdBody = asBody(created.body);
    assert.equal(created.status, 201, created.text);
    assert.equal(createdBody.connector_id, "whatsapp");
    assert.equal(createdBody.display_name, "WhatsApp - Ghazal");
    assert.equal(createdBody.validation?.status, "valid");
    assert.equal(createdBody.validation?.detected_format, "whatsapp_chat_export");
    assert.equal(createdBody.validation?.estimated_messages, 2);
    assert.equal(createdBody.validation?.estimated_attachments, 1);
    assert.equal(createdBody.validation?.source_identity?.title, "Ghazal");

    const batch = getDb()
      .prepare(
        `SELECT acquisition_method, source_format, parsed_count, media_coverage_json, warnings_json
           FROM acquisition_batches
          WHERE connector_instance_id = ?`
      )
      .get(createdBody.connection_id) as {
      acquisition_method: string;
      source_format: string;
      parsed_count: number;
      media_coverage_json: string;
      warnings_json: string;
    };
    assert.equal(batch.acquisition_method, "owner_artifact");
    assert.equal(batch.source_format, "whatsapp_chat_export");
    assert.equal(batch.parsed_count, 3);
    assert.equal((JSON.parse(batch.media_coverage_json) as { status: string }).status, "not_included");
    // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
    assert.match((JSON.parse(batch.warnings_json) as string[])[0] ?? "", /media files are not included/i);
  });
});

test("WhatsApp zip export with media attaches to an existing manual-upload connection", async () => {
  await withServer(async ({ asUrl }) => {
    await registerConnector(asUrl, "whatsapp");
    const cookie = await login(asUrl);

    const first = await createDraft(
      asUrl,
      cookie,
      "whatsapp",
      "WhatsApp Chat - Practice.txt",
      "[6/5/24, 9:15:22 AM] Practice: Hello",
      { displayName: "the owner WhatsApp" }
    );
    const firstBody = asBody(first.body);
    assert.equal(first.status, 201, first.text);
    assert.equal(firstBody.display_name, "the owner WhatsApp");

    const previewIntoExisting = await validateUpload(
      asUrl,
      cookie,
      "whatsapp",
      "WhatsApp Chat - Ghazal.txt",
      "[6/6/24, 10:15:22 AM] Alice: Checking target label",
      { connectionId: requireConnectionId(firstBody.connection_id) }
    );
    const previewIntoExistingBody = asBody(previewIntoExisting.body);
    assert.equal(previewIntoExisting.status, 200, previewIntoExisting.text);
    assert.equal(previewIntoExistingBody.display_name, "the owner WhatsApp");
    assert.equal(previewIntoExistingBody.next_step?.kind, "confirm_import");

    const zip = makeStoredZip([
      {
        data: "[6/6/24, 10:15:22 AM] Alice: <attached: IMG-20240606-WA0001.jpg>",
        name: "WhatsApp Chat - Ghazal.txt",
      },
      { data: Buffer.from([1, 2, 3]), name: "IMG-20240606-WA0001.jpg" },
    ]);
    const second = await createDraft(asUrl, cookie, "whatsapp", "WhatsApp Chat - Ghazal.zip", zip, {
      connectionId: requireConnectionId(firstBody.connection_id),
    });
    const secondBody = asBody(second.body);
    assert.equal(second.status, 201, second.text);
    assert.equal(secondBody.connection_id, firstBody.connection_id);
    assert.equal(secondBody.validation?.detected_format, "whatsapp_chat_export_zip");
    assert.equal(secondBody.validation?.media_coverage?.status, "included_for_import");
    assert.equal(secondBody.validation?.media_coverage?.attached_media_files, 1);

    const rowCount = (getDb().prepare("SELECT COUNT(*) AS count FROM connector_instances").get() as { count: number })
      .count;
    assert.equal(rowCount, 1, "adding another export to the same WhatsApp source must not create another connection");
    const batchCount = (getDb().prepare("SELECT COUNT(*) AS count FROM acquisition_batches").get() as { count: number })
      .count;
    assert.equal(batchCount, 2, "each accepted export keeps its own acquisition-batch receipt");
  });
});

test("manual upload preview rejects an incompatible target connection before import", async () => {
  await withServer(async ({ asUrl }) => {
    await registerConnector(asUrl, "google_maps");
    await registerConnector(asUrl, "whatsapp");
    const cookie = await login(asUrl);

    const timeline = await createDraft(asUrl, cookie, "google-maps");
    const timelineBody = asBody(timeline.body);
    assert.equal(timeline.status, 201, timeline.text);

    const preview = await validateUpload(
      asUrl,
      cookie,
      "whatsapp",
      "WhatsApp Chat - Practice.txt",
      "[6/5/24, 9:15:22 AM] Practice: Hello",
      { connectionId: requireConnectionId(timelineBody.connection_id) }
    );
    const previewBody = asBody(preview.body);
    assert.equal(preview.status, 409, preview.text);
    assert.equal(previewBody.error?.code, "connector_instance_connector_mismatch");
    assert.equal(previewBody.error?.param, "connection_id");

    const whatsappRows = (
      getDb().prepare("SELECT COUNT(*) AS count FROM connector_instances WHERE connector_id = 'whatsapp'").get() as {
        count: number;
      }
    ).count;
    assert.equal(whatsappRows, 0, "incompatible preview target must not create a WhatsApp draft");
  });
});

test("WhatsApp malformed zip is rejected before commit", async () => {
  await withServer(async ({ asUrl }) => {
    await registerConnector(asUrl, "whatsapp");
    const cookie = await login(asUrl);

    const malformed = Buffer.concat([Buffer.from("PK\u0003\u0004", "binary"), Buffer.from("not a usable zip")]);
    const created = await createDraft(asUrl, cookie, "whatsapp", "WhatsApp Chat - Broken.zip", malformed);
    const createdBody = asBody(created.body);
    assert.equal(created.status, 400, created.text);
    assert.equal(createdBody.error?.code, "import_file_unsupported");

    const rowCount = (getDb().prepare("SELECT COUNT(*) AS count FROM connector_instances").get() as { count: number })
      .count;
    assert.equal(rowCount, 0, "malformed zip validation must not create a draft");
  });
});

test("Timeline manual upload records coverage-safe validation without fixed refresh cooldown", async () => {
  await withServer(async ({ asUrl }) => {
    await registerConnector(asUrl, "google_maps");
    const cookie = await login(asUrl);
    const created = await createDraft(asUrl, cookie, "google-maps");
    const createdBody = asBody(created.body);
    assert.equal(created.status, 201, created.text);

    const bindingRow = getDb()
      .prepare(
        `SELECT source_binding_json
           FROM connector_instances
          WHERE connector_instance_id = ?`
      )
      .get(createdBody.connection_id) as { source_binding_json: string };
    const binding = JSON.parse(bindingRow.source_binding_json) as {
      import_validation: { status: string; date_range: { end: string } };
    };
    assert.equal(binding.import_validation.status, "valid");
    assert.equal(binding.import_validation.date_range.end, "2024-06-05T13:45:22.000Z");
    assert.equal(Object.hasOwn(binding, "cooldown_until"), false);
    assert.equal(Object.hasOwn(binding, "next_allowed_import_at"), false);
    assert.equal(Object.hasOwn(binding, "takeout_cadence"), false);
  });
});

test("unsafe or unsupported file names are rejected before a draft row is created", async () => {
  await withServer(async ({ asUrl }) => {
    await registerConnector(asUrl, "google_maps");
    const cookie = await login(asUrl);

    const traversal = await createDraft(asUrl, cookie, "google-maps", "../Timeline.json");
    const traversalBody = asBody(traversal.body);
    assert.equal(traversal.status, 400);
    assert.equal(traversalBody.error?.code, "import_file_name_rejected");
    findManualUploadAudit(traversal.resp, "failed");

    const wrong = await createDraft(asUrl, cookie, "google-maps", "passwords.csv");
    const wrongBody = asBody(wrong.body);
    assert.equal(wrong.status, 400);
    assert.equal(wrongBody.error?.code, "import_file_name_rejected");

    const rowCount = (getDb().prepare("SELECT COUNT(*) AS count FROM connector_instances").get() as { count: number })
      .count;
    assert.equal(rowCount, 0, "invalid upload inputs must not create a draft");
  });
});

test("Timeline validation rejects unsupported and empty files before a draft row is created", async () => {
  await withServer(async ({ asUrl }) => {
    await registerConnector(asUrl, "google_maps");
    const cookie = await login(asUrl);

    const unsupported = await createDraft(asUrl, cookie, "google-maps", "Timeline.json", '{"archive_jobs":[]}');
    const unsupportedBody = asBody(unsupported.body);
    assert.equal(unsupported.status, 400);
    assert.equal(unsupportedBody.error?.code, "import_file_unsupported");
    // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
    assert.match(unsupportedBody.error?.message ?? "", /Timeline JSON export/);

    const empty = await createDraft(asUrl, cookie, "google-maps", "Timeline.json", '{"timelineObjects":[]}');
    const emptyBody = asBody(empty.body);
    assert.equal(empty.status, 400);
    assert.equal(emptyBody.error?.code, "import_file_empty");
    // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
    assert.match(emptyBody.error?.message ?? "", /does not contain importable/);

    const rowCount = (getDb().prepare("SELECT COUNT(*) AS count FROM connector_instances").get() as { count: number })
      .count;
    assert.equal(rowCount, 0, "validation failures must not create a draft");
  });
});

test("wrong-source account-report artifacts are rejected before commit instead of inferred as an account match", async () => {
  await withServer(async ({ asUrl }) => {
    await registerConnector(asUrl, "google_maps");
    await registerConnector(asUrl, "whatsapp");
    const cookie = await login(asUrl);

    const accountReportJson = JSON.stringify({
      account: { email: "not-the-owner@example.com" },
      exportType: "google_account_report",
    });
    const timelineWrongSource = await createDraft(asUrl, cookie, "google-maps", "Timeline.json", accountReportJson);
    const timelineWrongSourceBody = asBody(timelineWrongSource.body);
    assert.equal(timelineWrongSource.status, 400);
    assert.equal(timelineWrongSourceBody.error?.code, "import_file_unsupported");
    // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
    assert.match(timelineWrongSourceBody.error?.message ?? "", /Timeline JSON export/);

    const whatsappAccountReport = await createDraft(
      asUrl,
      cookie,
      "whatsapp",
      "WhatsApp Chat - Account report.txt",
      "WhatsApp account information report\nPhone number: +1 555 0100"
    );
    const whatsappAccountReportBody = asBody(whatsappAccountReport.body);
    assert.equal(whatsappAccountReport.status, 400);
    assert.equal(whatsappAccountReportBody.error?.code, "import_file_unsupported");
    // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
    assert.match(whatsappAccountReportBody.error?.message ?? "", /chat export .*\.txt.*\.zip/i);

    const rowCount = (getDb().prepare("SELECT COUNT(*) AS count FROM connector_instances").get() as { count: number })
      .count;
    assert.equal(rowCount, 0, "wrong-source artifacts must not create a draft or infer account identity");
  });
});

test("a file no importer could open is refused before import when the server has no check of the connector's own", async () => {
  await withServer(async ({ asUrl }) => {
    // The server images leave the connectors' own checks out. An unknown kind has none either.
    const manifest = structuredClone(loadManifest("strava")) as {
      setup: { manual_or_upload: { accepted_file_extensions: string[]; validation: { kind: string } } };
    };
    manifest.setup.manual_or_upload.validation.kind = "no_check_on_this_server";
    manifest.setup.manual_or_upload.accepted_file_extensions = [".zip", ".csv", ".txt", ".json", ".xml"];
    const registered = await fetchJson(`${asUrl}/connectors`, {
      body: JSON.stringify(manifest),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(registered.status, 201, registered.text);
    const cookie = await login(asUrl);

    const endRecord = Buffer.concat([Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(18)]);
    const picture = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const longJson = `[${"1,".repeat(100_000)}1]`;
    const cases: [fileName: string, body: string | Buffer, refusedAs: string | null][] = [
      ["renamed.zip", "Date,Amount\n", "import_file_unsupported"],
      ["unfinished.zip", Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(200)]), "import_file_unsupported"],
      ["export.zip", endRecord, null],
      ["commented.zip", Buffer.concat([endRecord, Buffer.alloc(65_535, "c")]), null],
      ["picture.csv", picture, "import_file_unsupported"],
      ["picture.txt", picture, "import_file_unsupported"],
      ["blank.txt", " \n\n", "import_file_empty"],
      ["export.csv", "Date,Amount\n", null],
      ["unicode.csv", Buffer.from("\ufeffDate\tAmount\n", "utf16le"), null],
      ["page.json", "<!doctype html><p>Sign in</p>", "import_file_unsupported"],
      ["unfinished.json", longJson.slice(0, -1), "import_file_unsupported"],
      ["export.json", `\ufeff${longJson}\n`, null],
      ["unicode.json", Buffer.from(`\ufeff${longJson} `, "utf16le"), null],
      ["text.xml", "hello", "import_file_unsupported"],
      ["export.xml", `<?xml version="1.0"?>\n<data/>\n`, null],
    ];
    for (const [fileName, body, refusedAs] of cases) {
      const preview = await validateUpload(asUrl, cookie, "strava", fileName, body);
      const previewBody = asBody(preview.body);
      assert.equal(previewBody.error?.code ?? null, refusedAs, fileName);
      assert.equal(preview.status, refusedAs ? 400 : 200, fileName);
      if (!refusedAs) assert.equal(previewBody.validation, null, `${fileName}: nothing may claim the contents were checked`);
    }

    // "Import" without "Check the file first" goes another way and must refuse the same file.
    const staged = asBody((await stageUpload(asUrl, cookie, "strava", "picture.csv", picture)).body);
    const artifactId = staged.artifact_id;
    assert.ok(artifactId);
    const artifact = asBody((await waitForArtifact(asUrl, cookie, artifactId, ["failed"])).body);
    assert.equal(artifact.error?.code, "import_file_unsupported");
    const sources = getDb().prepare("SELECT COUNT(*) AS count FROM connector_instances").get() as { count: number };
    assert.equal(sources.count, 0);
  });
});

test("staged file upload requires an owner session and a browser-preflighted content type", async () => {
  await withServer(async ({ asUrl }) => {
    await registerConnector(asUrl, "google_maps");
    const url = new URL(`${asUrl}/_ref/connectors/google-maps/manual-upload-staged-artifact?file_name=Timeline.json`);
    assert.equal((await finishSet(asUrl, "", "google-maps", ["mua_unpublished"])).status, 401);
    const cookie = await login(asUrl);
    const simpleFinalize = await fetchJson(`${asUrl}/_ref/connectors/google-maps/manual-upload-set`, {
      body: JSON.stringify({ artifact_ids: ["mua_unpublished"] }),
      headers: { Accept: "application/json", "Content-Type": "text/plain", Cookie: cookie },
      method: "POST",
    });
    assert.equal(simpleFinalize.status, 415, simpleFinalize.text);

    const denied = await stageUpload(asUrl, "", "google-maps");
    assert.equal(denied.status, 401, denied.text);
    const simple = await fetchJson(url, {
      body: VALID_TIMELINE_BODY,
      headers: { Accept: "application/json", "Content-Type": "text/plain", Cookie: cookie },
      method: "POST",
    });
    assert.equal(simple.status, 415, simple.text);
    const preflight = await fetch(url, {
      headers: {
        Origin: "https://unrelated.example",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type",
      },
      method: "OPTIONS",
    });
    assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), null);
    const artifactCount = getDb().prepare("SELECT COUNT(*) AS count FROM manual_upload_artifacts").get() as {
      count: number;
    };
    assert.equal(artifactCount.count, 0);
  });
});

test("manual/upload setup refuses non-manual connectors and bearer-only callers", async () => {
  await withServer(async ({ asUrl }) => {
    await registerConnector(asUrl, "gmail");
    const cookie = await login(asUrl);

    const unsupported = await getSetup(asUrl, cookie, "gmail");
    const unsupportedBody = asBody(unsupported.body);
    assert.equal(unsupported.status, 409);
    assert.equal(unsupportedBody.error?.code, "manual_upload_unsupported");

    const bearerUrl = new URL(`${asUrl}/_ref/connectors/gmail/manual-upload-draft-connection`);
    bearerUrl.searchParams.set("file_name", "Timeline.json");
    const bearerOnly = await fetchJson(bearerUrl, {
      body: "{}",
      headers: {
        Accept: "application/json",
        Authorization: "Bearer owner-agent-token-that-is-not-a-cookie",
        "Content-Type": "application/octet-stream",
      },
      method: "POST",
    });
    const bearerOnlyBody = asBody(bearerOnly.body);
    assert.equal(bearerOnly.status, 401);
    assert.equal(bearerOnlyBody.error?.code, "owner_session_required");
  });
});
