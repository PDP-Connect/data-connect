// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, describe } from "node:test";
import { loadSyncState } from "../runtime/index.ts";
import {
  HUMAN_INTERACTION_MANIFEST,
  MINIMAL_MANIFEST,
  asRuntimeError,
  checkpointSummaryOf,
  closeServer,
  createTestConnector,
  fetchJson,
  fetchRecords,
  requireRunId,
  runTestConnector,
  setupConnector,
  startTestServer,
  closeTrackedTestServers,
  type RuntimeRunConnectorError,
  type TimelineBody,
} from "./collection-profile.fixture.ts";

// runConnector()'s onInteraction/onProgress callbacks receive connector-
// authored protocol messages typed `unknown` on RuntimeRunConnectorOptions
// (see runtime/index.ts) since the connector process is untrusted input.
// This suite's own connector fixtures only ever emit INTERACTION/PROGRESS
// messages shaped like this.
interface InteractionMessage {
  readonly kind?: string;
  readonly message?: string;
  readonly request_id?: string;
  readonly timeout_seconds?: number;
  readonly type?: string;
}

describe("Collection Profile conformance", () => {
  after(closeTrackedTestServers);

  // ── 6. INTERACTION completes and connector continues ──

  test("INTERACTION round-trip allows connector to continue collecting", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort, HUMAN_INTERACTION_MANIFEST);
    const asUrl = `http://localhost:${asPort}`;

    // Connector that emits INTERACTION, waits for response, then emits RECORD + DONE
    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-int-roundtrip-"));
    const connectorPath = join(tmpDir, "connector.mjs");
    writeFileSync(
      connectorPath,
      `
import { createInterface } from 'readline';
process.on('SIGTERM', () => process.exit(1));
const rl = createInterface({ input: process.stdin });
let started = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START' && !started) {
    started = true;
    process.stdout.write(JSON.stringify({ type: 'INTERACTION', request_id: 'int_1', kind: 'credentials', message: 'Enter password', schema: { type: 'object', properties: { password: { type: 'string', format: 'password' } }, required: ['password'] }, timeout_seconds: 300 }) + '\\n');
  } else if (msg.type === 'INTERACTION_RESPONSE') {
    // Got the response, now collect data
    process.stdout.write(JSON.stringify({ type: 'RECORD', stream: 'items', key: 'post_int', data: { id: 'post_int', value: 'after_interaction' }, emitted_at: new Date().toISOString() }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'DONE', status: 'succeeded', records_emitted: 1 }) + '\\n');
    rl.close();
    process.exit(0);
  }
});
`,
      "utf-8"
    );

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: HUMAN_INTERACTION_MANIFEST,
        // biome-ignore lint/suspicious/useAwait: localized test assertion preserves its explicit contract.
        onInteraction: async (message: unknown) => {
          const msg = message as InteractionMessage;
          assert.equal(msg.kind, "credentials");
          assert.equal(msg.message, "Enter password");
          assert.equal(msg.timeout_seconds, 300);
          return {
            data: { password: "test123" },
            request_id: msg.request_id,
            status: "success",
            type: "INTERACTION_RESPONSE",
          };
        },
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      assert.equal(result.status, "succeeded");
      assert.equal(result.records_emitted, 1);

      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const interactionRequired = (runTimeline.data || []).find(
        (event) => event.event_type === "run.interaction_required"
      );
      assert.ok(interactionRequired, "expected run.interaction_required event");
      assert.equal(interactionRequired.data.kind, "credentials");
      assert.equal(interactionRequired.data.stream, null);
      assert.equal(interactionRequired.data.message, "Enter password");
      assert.deepEqual(interactionRequired.data.schema, {
        properties: { password: { format: "password", type: "string" } },
        required: ["password"],
        type: "object",
      });
      assert.equal(interactionRequired.data.timeout_seconds, 300);

      const assistanceRequested = (runTimeline.data || []).find(
        (event) => event.event_type === "run.assistance_requested"
      );
      assert.ok(assistanceRequested, "expected run.assistance_requested event");
      assert.equal(assistanceRequested.interaction_id, "int_1");
      assert.equal(assistanceRequested.data.assistance_request_id, "int_1");
      assert.equal(assistanceRequested.data.progress_posture, "blocked");
      assert.equal(assistanceRequested.data.owner_action, "provide_value");
      assert.equal(assistanceRequested.data.response_contract, "response_required");
      assert.equal(assistanceRequested.data.sensitivity, "secret");
      assert.equal(assistanceRequested.data.kind, "credentials");
      assert.equal(assistanceRequested.data.message, "Enter password");
      assert.deepEqual(assistanceRequested.data.input_schema, {
        properties: { password: { format: "password", type: "string" } },
        required: ["password"],
        type: "object",
      });

      const interactionCompleted = (runTimeline.data || []).find(
        (event) => event.event_type === "run.interaction_completed"
      );
      assert.ok(interactionCompleted, "expected run.interaction_completed event");
      assert.equal(interactionCompleted.status, "success");
      assert.equal(interactionCompleted.data.status, "success");
      assert.equal(interactionCompleted.data.kind, "credentials");
      assert.equal(interactionCompleted.data.stream, null);

      const assistanceResolved = (runTimeline.data || []).find(
        (event) => event.event_type === "run.assistance_resolved"
      );
      assert.ok(assistanceResolved, "expected run.assistance_resolved event");
      assert.equal(assistanceResolved.interaction_id, "int_1");
      assert.equal(assistanceResolved.data.assistance_request_id, "int_1");
      assert.equal(assistanceResolved.data.status, "success");
      assert.equal(assistanceResolved.data.kind, "credentials");

      const serializedTimeline = JSON.stringify(runTimeline.data || []);
      assert.ok(
        !serializedTimeline.includes("test123"),
        "run timelines should not persist INTERACTION_RESPONSE secret values"
      );
    } finally {
      rmSync(tmpDir, { force: true, recursive: true });
      await closeServer(server);
    }
  });

  for (const [what, answers, left] of [
    ["answered at the second try leaves no open question", ["timeout", "success"], []],
    ["answered and then asked again without an answer leaves that question open", ["success", "timeout"], ["interaction_timeout"]],
  ] as const) {
    test(`a sign-in ${what}, when the sync fails later for another reason`, async (t) => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { ownerToken, connectorId } = await setupConnector(server, server.asPort, HUMAN_INTERACTION_MANIFEST);
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-int-second-try-"));
      t.after(async () => {
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      });
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
let asked = 0;
createInterface({ input: process.stdin }).on('line', () => {
  asked += 1;
  if (asked <= 2) {
    send({ type: 'INTERACTION', request_id: 'sign_in_' + asked, kind: 'credentials', message: 'Sign in', timeout_seconds: 300 });
  } else {
    send({ type: 'DONE', status: 'failed', records_emitted: 0, error: { code: 'page_changed', message: 'The page changed.', retryable: false } });
    process.exitCode = 1;
    process.stdin.destroy();
  }
});
`,
        "utf-8"
      );
      const replies: string[] = [...answers];
      const outcome: unknown = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: HUMAN_INTERACTION_MANIFEST,
        onInteraction: async (message: unknown) => ({
          request_id: (message as InteractionMessage).request_id,
          status: replies.shift(),
          type: "INTERACTION_RESPONSE",
        }),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${server.rsPort}`,
        state: null,
      }).catch(asRuntimeError);
      const { body: timeline } = await fetchJson<TimelineBody>(
        `http://localhost:${server.asPort}/_ref/runs/${encodeURIComponent(requireRunId(outcome as Parameters<typeof requireRunId>[0]))}/timeline`
      );
      const ended = timeline.data?.find((event) => event.event_type === "run.failed")?.data;
      assert.ok(ended, "the sync failed");
      const gaps = (ended.known_gaps ?? []) as { kind: string; reason: string }[];
      assert.deepEqual(gaps.filter((gap) => gap.kind === "interaction_required").map((gap) => gap.reason), left);
    });
  }

  test("what the person typed is not kept when the connector repeats it", async (t) => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort, HUMAN_INTERACTION_MANIFEST);
    // Short, and with a sign that no id, digest or time can hold.
    const typed = { method: "text_message", password: 'open "sesame"', pin: "48#1" };
    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-int-repeat-"));
    const traceDir = join(tmpDir, "trace");
    const connectorPath = join(tmpDir, "connector.mjs");
    writeFileSync(
      connectorPath,
      `
import { createInterface } from 'readline';
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const ask = (id, said, schema) => send({ type: 'INTERACTION', request_id: id, kind: 'credentials', message: 'Sign in' + said, schema, timeout_seconds: 300 });
createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START') {
    ask('int_1', '', { type: 'object', properties: { method: { type: 'string', enum: ['text_message', 'app'] }, password: { type: 'string' }, pin: { type: 'string' } } });
  } else if (msg.request_id === 'int_1') {
    const said = ' refused for ' + msg.data.password + ' and ' + msg.data.pin + ' by text_message';
    send({ type: 'PROGRESS', message: 'Progress' + said });
    send({ type: 'SKIP_RESULT', stream: 'items', reason: 'login_refused', message: 'Skip' + said, diagnostics: { detail: 'Diagnostics' + said } });
    send({ type: 'RECORD', stream: 'items', key: 'note', data: { id: 'note', value: 'my pin is ' + msg.data.pin }, emitted_at: new Date().toISOString() });
    ask('int_2', said, { type: 'object', properties: { password: { type: 'string', description: 'Schema' + said } } });
  } else {
    const said = ' refused for ' + msg.data.password + ' by text_message';
    send({ type: 'DONE', status: 'failed', records_emitted: 1, error: { code: 'login_refused', message: 'Done' + said, retryable: false } });
    process.exitCode = 1;
    process.stdin.destroy();
  }
});
`,
      "utf-8"
    );
    const previousTraceDir = process.env.PDPP_TRACE_DIR;
    process.env.PDPP_TRACE_DIR = traceDir;
    t.after(async () => {
      if (previousTraceDir === undefined) {
        delete process.env.PDPP_TRACE_DIR;
      } else {
        process.env.PDPP_TRACE_DIR = previousTraceDir;
      }
      rmSync(tmpDir, { force: true, recursive: true });
      await closeServer(server);
    });

    const progress: unknown[] = [];
    let outcome: unknown;
    try {
      outcome = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: HUMAN_INTERACTION_MANIFEST,
        onInteraction: async (message: unknown) => ({
          data: (message as InteractionMessage).request_id === "int_1" ? typed : { password: typed.password },
          request_id: (message as InteractionMessage).request_id,
          status: "success",
          type: "INTERACTION_RESPONSE",
        }),
        onProgress: (message: unknown) => progress.push(message),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });
    } catch (error) {
      const failure = asRuntimeError(error);
      outcome = { ...failure, text: failure.message };
    }
    const runId = requireRunId(outcome as Parameters<typeof requireRunId>[0]);
    const { body: timeline } = await fetchJson<TimelineBody>(
      `http://localhost:${asPort}/_ref/runs/${encodeURIComponent(runId)}/timeline`
    );
    const trace = readdirSync(traceDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"))
      .join("\n");
    const kept = { outcome, progress, timeline: timeline.data, trace };
    for (const [place, value] of Object.entries(kept)) {
      // Take the text apart at every level of quoting, so an escaped quote cannot hide the password.
      const text = JSON.stringify(value).replaceAll("\\", "");
      assert.ok(!text.includes(typed.password), `${place} must not hold the password`);
      assert.ok(!text.includes(typed.pin), `${place} must not hold the short code`);
    }

    // What happened stays readable, and a choice that the connector itself offered is not a secret.
    const said = JSON.stringify(timeline.data);
    for (const prefix of ["Progress", "Skip", "Diagnostics", "Sign in", "Schema", "Done"]) {
      const held = prefix === "Done" ? "[REDACTED]" : "[REDACTED] and [REDACTED]";
      const where = prefix === "Progress" ? JSON.stringify(progress) : said;
      assert.ok(where.includes(`${prefix} refused for ${held} by text_message`), `${prefix} text`);
    }
    assert.equal((outcome as { terminal_reason?: string }).terminal_reason, "connector_reported_failed");
    assert.ok(said.includes("login_refused"));

    // A record is the person's data. It is stored as the connector sent it.
    const [record] = await fetchRecords(rsPort, connectorId, ownerToken);
    assert.equal(record?.data?.value, "my pin is 48#1");
  });

  test("resolved OTP assistance completes a pending interaction after page advancement", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort, HUMAN_INTERACTION_MANIFEST);
    const tmpDir = mkdtempSync(join(process.cwd(), ".scratch-otp-manual-"));
    const connectorPath = join(tmpDir, "connector.mjs");
    writeFileSync(
      connectorPath,
      `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
let started = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START' && !started) {
    started = true;
    process.stdout.write(JSON.stringify({ type: 'INTERACTION', request_id: 'otp_manual_1', kind: 'otp', message: 'Enter code', schema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] }, timeout_seconds: 300 }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'ASSISTANCE_STATUS', assistance_request_id: 'otp_manual_1', status: 'resolved' }) + '\\n');
  } else if (msg.type === 'INTERACTION_RESPONSE') {
    process.stdout.write(JSON.stringify({ type: 'ASSISTANCE_STATUS', assistance_request_id: 'otp_manual_1', status: 'resolved' }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'DONE', status: 'succeeded', records_emitted: 0 }) + '\\n');
    rl.close();
    process.exit(0);
  }
});
`,
      "utf-8"
    );

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: HUMAN_INTERACTION_MANIFEST,
        onInteraction: async () =>
          new Promise(() => {
            // Keep the interaction pending until the connector advances the browser page.
          }),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });
      assert.equal(result.status, "succeeded");
    } finally {
      rmSync(tmpDir, { force: true, recursive: true });
      await closeServer(server);
    }
  });

  test("late OTP assistance status is ignored after a console response", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort, HUMAN_INTERACTION_MANIFEST);
    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-otp-late-status-"));
    const connectorPath = join(tmpDir, "connector.mjs");
    writeFileSync(
      connectorPath,
      `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
let started = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START' && !started) {
    started = true;
    process.stdout.write(JSON.stringify({ type: 'INTERACTION', request_id: 'otp_console_first', kind: 'otp', message: 'Enter code', schema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] }, timeout_seconds: 300 }) + '\\n');
  } else if (msg.type === 'INTERACTION_RESPONSE') {
    process.stdout.write(JSON.stringify({ type: 'ASSISTANCE_STATUS', assistance_request_id: 'otp_console_first', status: 'resolved' }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'DONE', status: 'succeeded', records_emitted: 0 }) + '\\n');
    rl.close();
    process.exit(0);
  }
});
`,
      "utf-8"
    );

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: HUMAN_INTERACTION_MANIFEST,
        onInteraction: async (message: unknown) => ({
          data: { code: "123456" },
          request_id: (message as InteractionMessage).request_id,
          status: "success",
          type: "INTERACTION_RESPONSE",
        }),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });
      assert.equal(result.status, "succeeded");
    } finally {
      rmSync(tmpDir, { force: true, recursive: true });
      await closeServer(server);
    }
  });

  test("browser-surface-backed otp INTERACTION projects streamable assistance with secret input", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort, HUMAN_INTERACTION_MANIFEST);
    const asUrl = `http://localhost:${asPort}`;

    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-interaction-browser-otp-"));
    const connectorPath = join(tmpDir, "connector.mjs");
    writeFileSync(
      connectorPath,
      `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
let started = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START' && !started) {
    started = true;
    process.stdout.write(JSON.stringify({
      type: 'INTERACTION',
      request_id: 'int_otp_browser',
      kind: 'otp',
      message: 'Enter code',
      schema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
      timeout_seconds: 300
    }) + '\\n');
    return;
  }
  if (msg.type === 'INTERACTION_RESPONSE') {
    process.stdout.write(JSON.stringify({ type: 'RECORD', stream: 'items', key: 'after_otp', data: { id: 'after_otp', value: 'continued' }, emitted_at: new Date().toISOString() }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'DONE', status: 'succeeded', records_emitted: 1 }) + '\\n');
    rl.close();
    process.exit(0);
  }
});
`,
      "utf-8"
    );

    try {
      const result = await runTestConnector({
        browserSurfaceEnv: {
          PDPP_BROWSER_SURFACE_REQUIRED: "neko",
          PDPP_BROWSER_SURFACE_STREAM_BASE_URL: "http://surface.example.test",
        },
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: HUMAN_INTERACTION_MANIFEST,
        // biome-ignore lint/suspicious/useAwait: localized test assertion preserves its explicit contract.
        onInteraction: async (message: unknown) => {
          const msg = message as InteractionMessage;
          assert.equal(msg.kind, "otp");
          return {
            data: { code: "otp-for-the-connector-only" },
            request_id: msg.request_id,
            status: "success",
            type: "INTERACTION_RESPONSE",
          };
        },
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      assert.equal(result.status, "succeeded");
      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const assistanceRequested = (runTimeline.data || []).find(
        (event) => event.event_type === "run.assistance_requested"
      );
      assert.ok(assistanceRequested, "expected run.assistance_requested event");
      assert.equal(assistanceRequested.interaction_id, "int_otp_browser");
      assert.equal(assistanceRequested.data.owner_action, "operate_attachment");
      assert.equal(assistanceRequested.data.response_contract, "response_required");
      assert.equal(assistanceRequested.data.sensitivity, "secret");
      assert.equal(assistanceRequested.data.kind, "otp");
      assert.deepEqual(assistanceRequested.data.attachments, [
        { kind: "browser_surface", role: "streaming_companion" },
      ]);
      assert.deepEqual(assistanceRequested.data.input_schema, {
        properties: { code: { type: "string" } },
        required: ["code"],
        type: "object",
      });
      assert.ok(
        !JSON.stringify(runTimeline.data || []).includes("otp-for-the-connector-only"),
        "run timelines should not persist OTP values"
      );

      const hostResult = await runTestConnector({
        browserSurfaceEnv: {
          PDPP_BROWSER_SURFACE_REMOTE_CDP_URL: "http://127.0.0.1:9222",
          PDPP_BROWSER_SURFACE_REQUIRED: "neko",
        },
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: HUMAN_INTERACTION_MANIFEST,
        // biome-ignore lint/suspicious/useAwait: localized test assertion preserves its explicit contract.
        onInteraction: async (message: unknown) => {
          const msg = message as InteractionMessage;
          assert.equal(msg.kind, "otp");
          return {
            data: { code: "another-otp-for-the-connector-only" },
            request_id: msg.request_id,
            status: "success",
            type: "INTERACTION_RESPONSE",
          };
        },
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });
      assert.equal(hostResult.status, "succeeded");
      const { body: hostTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(hostResult))}/timeline`
      );
      const hostAssistance = (hostTimeline.data || []).find((event) => event.event_type === "run.assistance_requested");
      assert.ok(hostAssistance, "expected host-mode OTP assistance event");
      // PDPP_BROWSER_SURFACE_REMOTE_CDP_URL is a real browser-control
      // capability (hasBrowserSurfaceStream in runtime/index.ts), the same
      // as the stream-base-url case above, so host-mode OTP also gets the
      // streaming companion attachment rather than a bare provide_value.
      assert.equal(hostAssistance.data.owner_action, "operate_attachment");
      assert.deepEqual(hostAssistance.data.attachments, [{ kind: "browser_surface", role: "streaming_companion" }]);
      assert.deepEqual(hostAssistance.data.input_schema, {
        properties: { code: { type: "string" } },
        required: ["code"],
        type: "object",
      });
      assert.ok(
        !JSON.stringify(hostTimeline.data || []).includes("another-otp-for-the-connector-only"),
        "host-mode run timelines must not persist OTP values"
      );
    } finally {
      rmSync(tmpDir, { force: true, recursive: true });
      await closeServer(server);
    }
  });

  test("nonblocking ASSISTANCE records assistance without interaction-required behavior", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;

    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-assistance-nonblocking-"));
    const connectorPath = join(tmpDir, "connector.mjs");
    writeFileSync(
      connectorPath,
      `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
let started = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START' && !started) {
    started = true;
    process.stdout.write(JSON.stringify({
      type: 'ASSISTANCE',
      assistance_request_id: 'asst_1',
      progress_posture: 'running',
      owner_action: 'act_elsewhere',
      response_contract: 'none',
      sensitivity: 'non_secret',
      message: 'Approve at https://example.com/sensitive?token=secret with qr_secret=raw-qr-secret.',
      timeout_seconds: 120,
      input_schema: {
        type: 'object',
        properties: {
          otp: { type: 'string', default: '654321' },
          password: { type: 'string', format: 'password', examples: ['durable-password'] },
          note: { type: 'string', default: 'safe-default-also-redacted' }
        }
      },
      attachments: [{
        kind: 'url',
        role: 'approval',
        label: 'Open approval page https://example.com/sensitive?token=label-secret',
        ref: 'approval_ref_1',
        url: 'https://example.com/sensitive?token=secret',
        cdp_url: 'ws://example.com/devtools/browser/secret'
      }, {
        kind: 'qr',
        role: 'approval',
        label: 'Scan QR qr_secret=label-qr-secret',
        ref: 'qr_ref_1',
        status: 'available qr_secret=status-qr-secret',
        payload: 'otpauth://totp/example?secret=RAWQRSECRET',
        image_data: 'data:image/png;base64,RAWQRSECRET'
      }]
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      type: 'ASSISTANCE_STATUS',
      assistance_request_id: 'asst_1',
      status: 'resolved',
      message: 'Approval accepted at https://example.com/done?bearer=secret.'
    }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'RECORD', stream: 'items', key: 'after_assistance', data: { id: 'after_assistance', value: 'continued' }, emitted_at: new Date().toISOString() }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'DONE', status: 'succeeded', records_emitted: 1 }) + '\\n');
    rl.close();
    process.exit(0);
  }
});
`,
      "utf-8"
    );

    try {
      let onInteractionCalled = false;
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: MINIMAL_MANIFEST,
        // biome-ignore lint/suspicious/useAwait: localized test assertion preserves its explicit contract.
        onInteraction: async () => {
          onInteractionCalled = true;
          return { request_id: "unexpected", status: "success", type: "INTERACTION_RESPONSE" };
        },
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      assert.equal(result.status, "succeeded");
      assert.equal(result.records_emitted, 1);
      assert.equal(onInteractionCalled, false, "nonblocking ASSISTANCE must not wait for interaction input");

      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const assistanceRequested = (runTimeline.data || []).find(
        (event) => event.event_type === "run.assistance_requested"
      );
      assert.ok(assistanceRequested, "expected run.assistance_requested event");
      assert.equal(assistanceRequested.data.assistance_request_id, "asst_1");
      assert.equal(assistanceRequested.data.progress_posture, "running");
      assert.equal(assistanceRequested.data.owner_action, "act_elsewhere");
      assert.equal(assistanceRequested.data.response_contract, "none");
      assert.equal(assistanceRequested.data.message, "Approve at [REDACTED_URL] with qr_secret=[REDACTED]");
      assert.deepEqual(assistanceRequested.data.attachments, [
        {
          kind: "url",
          label: "Open approval page [REDACTED_URL]",
          ref: "approval_ref_1",
          role: "approval",
        },
        {
          kind: "qr",
          label: "Scan QR qr_secret=[REDACTED]",
          ref: "qr_ref_1",
          role: "approval",
          status: "available qr_secret=[REDACTED]",
        },
      ]);
      assert.deepEqual(assistanceRequested.data.input_schema, {
        properties: {
          note: { default: "[REDACTED]", type: "string" },
          otp: { default: "[REDACTED]", type: "string" },
          password: { examples: "[REDACTED]", format: "password", type: "string" },
        },
        type: "object",
      });
      const assistanceResolved = (runTimeline.data || []).find(
        (event) => event.event_type === "run.assistance_resolved"
      );
      assert.ok(assistanceResolved, "expected run.assistance_resolved event");
      assert.equal(assistanceResolved.data.assistance_request_id, "asst_1");
      assert.equal(assistanceResolved.data.status, "resolved");
      assert.equal(assistanceResolved.data.message, "Approval accepted at [REDACTED_URL]");
      const finished = (runTimeline.data || []).find((event) => event.event_type === "run.completed");
      assert.deepEqual([finished?.data.asked_person, finished?.data.asked_unanswered], [true, undefined]);
      assert.ok(!(runTimeline.data || []).some((event) => event.event_type === "run.interaction_required"));
      assert.ok(!(runTimeline.data || []).some((event) => event.event_type === "run.interaction_completed"));
      const serializedTimeline = JSON.stringify(runTimeline.data || []);
      assert.doesNotMatch(
        serializedTimeline,
        // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
        /token=secret|token=label-secret|devtools\/browser\/secret|RAWQRSECRET|raw-qr-secret|label-qr-secret|status-qr-secret|654321|durable-password|bearer=secret/
      );
      assert.ok(!assistanceRequested.data.attachments.some((attachment) => attachment.kind === "browser_surface"));
    } finally {
      rmSync(tmpDir, { force: true, recursive: true });
      await closeServer(server);
    }
  });

  test("runtime terminates timed-out nonblocking ASSISTANCE that never resolves", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;

    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-assistance-timeout-"));
    const connectorPath = join(tmpDir, "connector.mjs");
    writeFileSync(
      connectorPath,
      `
import { createInterface } from 'readline';
process.on('SIGTERM', () => process.exit(0));
const keepalive = setInterval(() => {}, 1000);
const rl = createInterface({ input: process.stdin });
let started = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START' && !started) {
    started = true;
    process.stdout.write(JSON.stringify({
      type: 'ASSISTANCE',
      assistance_request_id: 'asst_timeout_1',
      progress_posture: 'running',
      owner_action: 'act_elsewhere',
      response_contract: 'none',
      sensitivity: 'non_secret',
      message: 'Approve externally.',
      timeout_seconds: 0.05
    }) + '\\n');
  }
});
process.on('exit', () => clearInterval(keepalive));
`,
      "utf-8"
    );

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: MINIMAL_MANIFEST,
        // biome-ignore lint/suspicious/useAwait: localized test assertion preserves its explicit contract.
        onInteraction: async () => {
          throw new Error("nonblocking assistance must not call onInteraction");
        },
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      assert.equal(result.status, "failed");
      assert.equal(result.terminal_reason, "assistance_timed_out");
      assert.equal(result.records_emitted, 0);
      // Diagnosability fix (chatgpt-ingest-and-assistance-failure-modes-2026-08-18):
      // the RESOLVED runConnector() promise — what the scheduler actually
      // reads into run_history.failure_reason — previously had NO
      // failure_message for a timed-out run at all (deriveClosedRunResolution
      // only populated one for a plain connector-exit-before-DONE case) and
      // mislabeled failure_origin "connector" when it did apply. The specific,
      // named cause ("Run exceeded a connector assistance timeout.") existed
      // ONLY on the terminal spine event (asserted below), invisible to
      // run_history without a separate spine lookup. Both surfaces must now
      // agree.
      assert.equal(result.failure_message, "Run exceeded a connector assistance timeout.");
      assert.equal(result.failure_origin, "runtime");

      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const assistanceTimedOut = (runTimeline.data || []).find(
        (event) => event.event_type === "run.assistance_timed_out"
      );
      assert.ok(assistanceTimedOut, "expected run.assistance_timed_out event");
      assert.equal(assistanceTimedOut.data.assistance_request_id, "asst_timeout_1");
      assert.equal(assistanceTimedOut.data.status, "timeout");
      assert.equal(assistanceTimedOut.data.reason, "assistance_timed_out");

      const failed = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
      assert.ok(failed, "expected run.failed event");
      assert.equal(failed.data.reason, "assistance_timed_out");
      assert.equal(failed.data.failure_origin, "runtime");
      assert.equal(failed.data.asked_unanswered, true, "the source must wait for the person, not ask again by itself");
    } finally {
      rmSync(tmpDir, { force: true, recursive: true });
      await closeServer(server);
    }
  });

  test("runtime rejects response-required ASSISTANCE without compatibility path", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;

    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-assistance-response-required-"));
    const connectorPath = join(tmpDir, "connector.mjs");
    writeFileSync(
      connectorPath,
      `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START') {
    process.stdout.write(JSON.stringify({
      type: 'ASSISTANCE',
      progress_posture: 'blocked',
      owner_action: 'provide_value',
      response_contract: 'response_required',
      message: 'Enter the code.'
    }) + '\\n');
  }
});
`,
      "utf-8"
    );

    try {
      let rejected: RuntimeRunConnectorError | undefined;
      await assert.rejects(
        () =>
          runTestConnector({
            collectionMode: "full_refresh",
            connectorId,
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            state: null,
          }),
        (err) => {
          rejected = asRuntimeError(err);
          assert.equal(
            rejected.message,
            "Connector emitted unsupported ASSISTANCE.response_contract: response_required is not supported by the nonblocking ASSISTANCE path"
          );
          return true;
        }
      );

      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(rejected))}/timeline`
      );
      assert.ok(!(runTimeline.data || []).some((event) => event.event_type === "run.assistance_requested"));
      assert.ok((runTimeline.data || []).some((event) => event.event_type === "run.failed"));
    } finally {
      rmSync(tmpDir, { force: true, recursive: true });
      await closeServer(server);
    }
  });

  test("nonblocking ASSISTANCE records retry/backoff and explicit escalation transitions", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;

    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-assistance-escalation-"));
    const connectorPath = join(tmpDir, "connector.mjs");
    writeFileSync(
      connectorPath,
      `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START') {
    process.stdout.write(JSON.stringify({
      type: 'ASSISTANCE',
      assistance_request_id: 'asst_retry',
      progress_posture: 'waiting_retry',
      owner_action: 'none',
      response_contract: 'none',
      sensitivity: 'none',
      message: 'Waiting for upstream retry window.'
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      type: 'ASSISTANCE_STATUS',
      assistance_request_id: 'asst_retry',
      status: 'escalated',
      message: 'Retry window expired; owner action is now required.'
    }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'DONE', status: 'succeeded', records_emitted: 0 }) + '\\n');
    rl.close();
    process.exit(0);
  }
});
`,
      "utf-8"
    );

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: MINIMAL_MANIFEST,
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      assert.equal(result.status, "succeeded");

      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const assistanceRequested = (runTimeline.data || []).find(
        (event) => event.event_type === "run.assistance_requested"
      );
      assert.ok(assistanceRequested, "expected run.assistance_requested event");
      assert.equal(assistanceRequested.data.progress_posture, "waiting_retry");
      assert.equal(assistanceRequested.data.owner_action, "none");
      assert.equal(assistanceRequested.data.response_contract, "none");
      assert.ok(
        !("attachments" in assistanceRequested.data),
        "retry/backoff assistance should not imply a browser attachment"
      );

      const assistanceEscalated = (runTimeline.data || []).find(
        (event) => event.event_type === "run.assistance_escalated"
      );
      assert.ok(assistanceEscalated, "expected run.assistance_escalated event");
      assert.equal(assistanceEscalated.data.assistance_request_id, "asst_retry");
      assert.equal(assistanceEscalated.data.progress_posture, "waiting_retry");
      assert.equal(assistanceEscalated.data.owner_action, "none");
      assert.equal(assistanceEscalated.data.response_contract, "none");
    } finally {
      rmSync(tmpDir, { force: true, recursive: true });
      await closeServer(server);
    }
  });

  test("runtime rejects connector output emitted while waiting for INTERACTION_RESPONSE", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort, HUMAN_INTERACTION_MANIFEST);
    const asUrl = `http://localhost:${asPort}`;

    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-int-blocked-output-"));
    const connectorPath = join(tmpDir, "connector.mjs");
    writeFileSync(
      connectorPath,
      `
import { createInterface } from 'readline';
process.on('SIGTERM', () => process.exit(1));
const rl = createInterface({ input: process.stdin });
let started = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START' && !started) {
    started = true;
    process.stdout.write(JSON.stringify({
      type: 'INTERACTION',
      request_id: 'int_blocked_1',
      kind: 'credentials',
      message: 'Enter password',
      schema: { type: 'object', properties: { password: { type: 'string', format: 'password' } }, required: ['password'] },
      timeout_seconds: 300
    }) + '\\n');
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        type: 'RECORD',
        stream: 'items',
        key: 'should_not_land',
        data: { id: 'should_not_land', value: 'protocol_violation' },
        emitted_at: new Date().toISOString()
      }) + '\\n');
    }, 10);
  }
});
`,
      "utf-8"
    );

    try {
      let rejected: RuntimeRunConnectorError | undefined;
      await assert.rejects(
        async () => {
          await runTestConnector({
            collectionMode: "full_refresh",
            connectorId,
            connectorPath,
            manifest: HUMAN_INTERACTION_MANIFEST,
            onInteraction: async () => new Promise(() => undefined),
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            state: null,
          });
        },
        (err) => {
          rejected = asRuntimeError(err);
          assert.equal(rejected.message, "Connector emitted RECORD while waiting for INTERACTION_RESPONSE");
          assert.equal(rejected.failure_reason, "connector_protocol_violation");
          assert.equal(checkpointSummaryOf(rejected).records_flushed, 0);
          assert.equal(checkpointSummaryOf(rejected).buffered_records_dropped, 0);
          assert.equal(checkpointSummaryOf(rejected).state_streams_staged, 0);
          assert.equal(checkpointSummaryOf(rejected).state_streams_committed, 0);
          assert.equal(checkpointSummaryOf(rejected).commit_status, "not_committed");
          return true;
        }
      );

      const bodyRecords = await fetchRecords(rsPort, connectorId, ownerToken);
      assert.equal(bodyRecords.length, 0, "blocked interaction output should not be durably written");

      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(rejected))}/timeline`
      );
      const runTypes = (runTimeline.data || []).map((event) => event.event_type);
      assert.ok(runTypes.includes("run.interaction_required"));
      assert.ok(!runTypes.includes("run.interaction_completed"));
      assert.ok(!runTypes.includes("run.completed"));
      assert.ok(runTypes.includes("run.failed"));

      const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
      assert.ok(failedEvent, "expected run.failed event for blocked interaction protocol violation");
      assert.equal(failedEvent.data.reason, "connector_protocol_violation");
      assert.equal(failedEvent.data.records_flushed, 0);
      assert.equal(failedEvent.data.buffered_records_dropped, 0);
      assert.equal(failedEvent.data.state_streams_staged, 0);
      assert.equal(failedEvent.data.state_streams_committed, 0);
      assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
    } finally {
      rmSync(tmpDir, { force: true, recursive: true });
      await closeServer(server);
    }
  });

  test(
    "runtime rejects STATE emitted while waiting for INTERACTION_RESPONSE and does not stage checkpoints",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort, HUMAN_INTERACTION_MANIFEST);
      const asUrl = `http://localhost:${asPort}`;

      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-int-blocked-state-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
process.on('SIGTERM', () => process.exit(1));
const rl = createInterface({ input: process.stdin });
let started = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START' && !started) {
    started = true;
    process.stdout.write(JSON.stringify({
      type: 'INTERACTION',
      request_id: 'int_blocked_state_1',
      kind: 'credentials',
      message: 'Enter password',
      schema: { type: 'object', properties: { password: { type: 'string', format: 'password' } }, required: ['password'] },
      timeout_seconds: 300
    }) + '\\n');
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        type: 'STATE',
        stream: 'items',
        cursor: { after: 'should_not_stage_checkpoint' }
      }) + '\\n');
    }, 10);
  }
});
`,
        "utf-8"
      );

      try {
        let rejected: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          async () => {
            await runTestConnector({
              collectionMode: "incremental",
              connectorId,
              connectorPath,
              manifest: HUMAN_INTERACTION_MANIFEST,
              onInteraction: async () => new Promise(() => undefined),
              ownerToken,
              persistState: true,
              rsUrl: `http://localhost:${rsPort}`,
              state: null,
            });
          },
          (err) => {
            rejected = asRuntimeError(err);
            assert.equal(rejected.message, "Connector emitted STATE while waiting for INTERACTION_RESPONSE");
            assert.equal(rejected.failure_reason, "connector_protocol_violation");
            assert.equal(checkpointSummaryOf(rejected).records_flushed, 0);
            assert.equal(checkpointSummaryOf(rejected).buffered_records_dropped, 0);
            assert.equal(checkpointSummaryOf(rejected).state_streams_staged, 0);
            assert.equal(checkpointSummaryOf(rejected).state_streams_committed, 0);
            assert.equal(checkpointSummaryOf(rejected).commit_status, "not_committed");
            return true;
          }
        );

        const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
        assert.ok(!state?.items, "blocked interaction state output should not stage or persist checkpoint state");

        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(rejected))}/timeline`
        );
        const runTypes = (runTimeline.data || []).map((event) => event.event_type);
        assert.ok(runTypes.includes("run.interaction_required"));
        assert.ok(!runTypes.includes("run.interaction_completed"));
        assert.ok(!runTypes.includes("run.state_staged"));
        assert.ok(!runTypes.includes("run.state_advanced"));
        assert.ok(!runTypes.includes("run.completed"));
        assert.ok(runTypes.includes("run.failed"));

        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "expected run.failed event for blocked interaction state protocol violation");
        assert.equal(failedEvent.data.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data.records_flushed, 0);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.state_streams_staged, 0);
        assert.equal(failedEvent.data.state_streams_committed, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  test(
    "runtime rejects PROGRESS emitted while waiting for INTERACTION_RESPONSE and does not record progress artifacts",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort, HUMAN_INTERACTION_MANIFEST);
      const asUrl = `http://localhost:${asPort}`;

      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-int-blocked-progress-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
process.on('SIGTERM', () => process.exit(1));
const rl = createInterface({ input: process.stdin });
let started = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START' && !started) {
    started = true;
    process.stdout.write(JSON.stringify({
      type: 'INTERACTION',
      request_id: 'int_blocked_progress_1',
      kind: 'credentials',
      message: 'Enter password',
      schema: { type: 'object', properties: { password: { type: 'string', format: 'password' } }, required: ['password'] },
      timeout_seconds: 300
    }) + '\\n');
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        type: 'PROGRESS',
        stream: 'items',
        message: 'should_not_be_recorded'
      }) + '\\n');
    }, 10);
  }
});
`,
        "utf-8"
      );

      try {
        let rejected: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          async () => {
            await runTestConnector({
              collectionMode: "full_refresh",
              connectorId,
              connectorPath,
              manifest: HUMAN_INTERACTION_MANIFEST,
              onInteraction: async () => new Promise(() => undefined),
              ownerToken,
              persistState: true,
              rsUrl: `http://localhost:${rsPort}`,
              state: null,
            });
          },
          (err) => {
            rejected = asRuntimeError(err);
            assert.equal(rejected.message, "Connector emitted PROGRESS while waiting for INTERACTION_RESPONSE");
            assert.equal(rejected.failure_reason, "connector_protocol_violation");
            assert.equal(checkpointSummaryOf(rejected).records_flushed, 0);
            assert.equal(checkpointSummaryOf(rejected).buffered_records_dropped, 0);
            assert.equal(checkpointSummaryOf(rejected).state_streams_staged, 0);
            assert.equal(checkpointSummaryOf(rejected).state_streams_committed, 0);
            assert.equal(checkpointSummaryOf(rejected).commit_status, "not_committed");
            return true;
          }
        );

        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(rejected))}/timeline`
        );
        const runTypes = (runTimeline.data || []).map((event) => event.event_type);
        assert.ok(runTypes.includes("run.interaction_required"));
        assert.ok(!runTypes.includes("run.interaction_completed"));
        assert.ok(!runTypes.includes("run.progress_reported"));
        assert.ok(!runTypes.includes("run.completed"));
        assert.ok(runTypes.includes("run.failed"));

        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "expected run.failed event for blocked interaction progress protocol violation");
        assert.equal(failedEvent.data.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data.records_flushed, 0);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.state_streams_staged, 0);
        assert.equal(failedEvent.data.state_streams_committed, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  test(
    "runtime rejects SKIP_RESULT emitted while waiting for INTERACTION_RESPONSE and does not record skip artifacts",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort, HUMAN_INTERACTION_MANIFEST);
      const asUrl = `http://localhost:${asPort}`;

      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-int-blocked-skip-result-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
process.on('SIGTERM', () => process.exit(1));
const rl = createInterface({ input: process.stdin });
let started = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START' && !started) {
    started = true;
    process.stdout.write(JSON.stringify({
      type: 'INTERACTION',
      request_id: 'int_blocked_skip_1',
      kind: 'credentials',
      message: 'Enter password',
      schema: { type: 'object', properties: { password: { type: 'string', format: 'password' } }, required: ['password'] },
      timeout_seconds: 300
    }) + '\\n');
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        type: 'SKIP_RESULT',
        stream: 'items',
        reason: 'should_not_be_recorded',
        message: 'blocked by pending interaction'
      }) + '\\n');
    }, 10);
  }
});
`,
        "utf-8"
      );

      try {
        let rejected: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          async () => {
            await runTestConnector({
              collectionMode: "full_refresh",
              connectorId,
              connectorPath,
              manifest: HUMAN_INTERACTION_MANIFEST,
              onInteraction: async () => new Promise(() => undefined),
              ownerToken,
              persistState: true,
              rsUrl: `http://localhost:${rsPort}`,
              state: null,
            });
          },
          (err) => {
            rejected = asRuntimeError(err);
            assert.equal(rejected.message, "Connector emitted SKIP_RESULT while waiting for INTERACTION_RESPONSE");
            assert.equal(rejected.failure_reason, "connector_protocol_violation");
            assert.equal(checkpointSummaryOf(rejected).records_flushed, 0);
            assert.equal(checkpointSummaryOf(rejected).buffered_records_dropped, 0);
            assert.equal(checkpointSummaryOf(rejected).state_streams_staged, 0);
            assert.equal(checkpointSummaryOf(rejected).state_streams_committed, 0);
            assert.equal(checkpointSummaryOf(rejected).commit_status, "not_committed");
            return true;
          }
        );

        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(rejected))}/timeline`
        );
        const runTypes = (runTimeline.data || []).map((event) => event.event_type);
        assert.ok(runTypes.includes("run.interaction_required"));
        assert.ok(!runTypes.includes("run.interaction_completed"));
        assert.ok(!runTypes.includes("run.stream_skipped"));
        assert.ok(!runTypes.includes("run.completed"));
        assert.ok(runTypes.includes("run.failed"));

        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "expected run.failed event for blocked interaction skip-result protocol violation");
        assert.equal(failedEvent.data.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data.records_flushed, 0);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.state_streams_staged, 0);
        assert.equal(failedEvent.data.state_streams_committed, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  test("runtime rejects a second INTERACTION emitted while waiting for INTERACTION_RESPONSE", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort, HUMAN_INTERACTION_MANIFEST);
    const asUrl = `http://localhost:${asPort}`;

    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-int-overlap-"));
    const connectorPath = join(tmpDir, "connector.mjs");
    writeFileSync(
      connectorPath,
      `
import { createInterface } from 'readline';
process.on('SIGTERM', () => process.exit(1));
const rl = createInterface({ input: process.stdin });
let started = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START' && !started) {
    started = true;
    process.stdout.write(JSON.stringify({
      type: 'INTERACTION',
      request_id: 'int_overlap_1',
      kind: 'credentials',
      message: 'Enter password',
      schema: { type: 'object', properties: { password: { type: 'string', format: 'password' } }, required: ['password'] },
      timeout_seconds: 300
    }) + '\\n');
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        type: 'INTERACTION',
        request_id: 'int_overlap_2',
        kind: 'confirmation',
        message: 'Confirm retry',
        schema: { type: 'object' },
        timeout_seconds: 300
      }) + '\\n');
    }, 10);
  }
});
`,
      "utf-8"
    );

    try {
      let rejected: RuntimeRunConnectorError | undefined;
      await assert.rejects(
        async () => {
          await runTestConnector({
            collectionMode: "full_refresh",
            connectorId,
            connectorPath,
            manifest: HUMAN_INTERACTION_MANIFEST,
            onInteraction: async () => new Promise(() => undefined),
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            state: null,
          });
        },
        (err) => {
          rejected = asRuntimeError(err);
          assert.equal(rejected.message, "Connector emitted INTERACTION while waiting for INTERACTION_RESPONSE");
          assert.equal(rejected.failure_reason, "connector_protocol_violation");
          assert.equal(checkpointSummaryOf(rejected).records_flushed, 0);
          assert.equal(checkpointSummaryOf(rejected).buffered_records_dropped, 0);
          assert.equal(checkpointSummaryOf(rejected).state_streams_staged, 0);
          assert.equal(checkpointSummaryOf(rejected).state_streams_committed, 0);
          assert.equal(checkpointSummaryOf(rejected).commit_status, "not_committed");
          return true;
        }
      );

      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(rejected))}/timeline`
      );
      const interactionRequiredEvents = (runTimeline.data || []).filter(
        (event) => event.event_type === "run.interaction_required"
      );
      assert.equal(
        interactionRequiredEvents.length,
        1,
        "only the first interaction should be admitted to the run timeline"
      );
      assert.ok(!(runTimeline.data || []).some((event) => event.event_type === "run.interaction_completed"));

      const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
      assert.ok(failedEvent, "expected run.failed event for overlapping interaction protocol violation");
      assert.equal(failedEvent.data.reason, "connector_protocol_violation");
      assert.equal(failedEvent.data.records_flushed, 0);
      assert.equal(failedEvent.data.buffered_records_dropped, 0);
      assert.equal(failedEvent.data.state_streams_staged, 0);
      assert.equal(failedEvent.data.state_streams_committed, 0);
      assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
    } finally {
      rmSync(tmpDir, { force: true, recursive: true });
      await closeServer(server);
    }
  });

  test(
    "runtime rejects DONE emitted while waiting for INTERACTION_RESPONSE and does not record terminal artifacts",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort, HUMAN_INTERACTION_MANIFEST);
      const asUrl = `http://localhost:${asPort}`;

      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-int-blocked-done-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
process.on('SIGTERM', () => process.exit(1));
const rl = createInterface({ input: process.stdin });
let started = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START' && !started) {
    started = true;
    process.stdout.write(JSON.stringify({
      type: 'INTERACTION',
      request_id: 'int_blocked_done_1',
      kind: 'credentials',
      message: 'Enter password',
      schema: { type: 'object', properties: { password: { type: 'string', format: 'password' } }, required: ['password'] },
      timeout_seconds: 300
    }) + '\\n');
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        type: 'DONE',
        status: 'succeeded',
        records_emitted: 0
      }) + '\\n');
    }, 10);
  }
});
`,
        "utf-8"
      );

      try {
        let rejected: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          async () => {
            await runTestConnector({
              collectionMode: "full_refresh",
              connectorId,
              connectorPath,
              manifest: HUMAN_INTERACTION_MANIFEST,
              onInteraction: async () => new Promise(() => undefined),
              ownerToken,
              persistState: true,
              rsUrl: `http://localhost:${rsPort}`,
              state: null,
            });
          },
          (err) => {
            rejected = asRuntimeError(err);
            assert.equal(rejected.message, "Connector emitted DONE while waiting for INTERACTION_RESPONSE");
            assert.equal(rejected.failure_reason, "connector_protocol_violation");
            assert.equal(checkpointSummaryOf(rejected).records_flushed, 0);
            assert.equal(checkpointSummaryOf(rejected).buffered_records_dropped, 0);
            assert.equal(checkpointSummaryOf(rejected).state_streams_staged, 0);
            assert.equal(checkpointSummaryOf(rejected).state_streams_committed, 0);
            assert.equal(checkpointSummaryOf(rejected).commit_status, "not_committed");
            return true;
          }
        );

        const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
        assert.ok(!state?.items, "blocked interaction DONE should not stage or persist checkpoint state");

        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(rejected))}/timeline`
        );
        const runTypes = (runTimeline.data || []).map((event) => event.event_type);
        assert.ok(runTypes.includes("run.interaction_required"));
        assert.ok(!runTypes.includes("run.interaction_completed"));
        assert.ok(!runTypes.includes("run.completed"));
        assert.ok(runTypes.includes("run.failed"));

        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "expected run.failed event for blocked interaction terminal protocol violation");
        assert.equal(failedEvent.data.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data.records_flushed, 0);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.state_streams_staged, 0);
        assert.equal(failedEvent.data.state_streams_committed, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  test(
    "runtime keeps a failed DONE's error as connector_error when DONE arrives while waiting for INTERACTION_RESPONSE",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort, HUMAN_INTERACTION_MANIFEST);
      const asUrl = `http://localhost:${asPort}`;

      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-int-blocked-done-error-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
process.on('SIGTERM', () => process.exit(1));
const rl = createInterface({ input: process.stdin });
let started = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START' && !started) {
    started = true;
    process.stdout.write(JSON.stringify({
      type: 'INTERACTION',
      request_id: 'int_blocked_done_error_1',
      kind: 'otp',
      message: 'Enter the code',
      schema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
      timeout_seconds: 300
    }) + '\\n');
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        type: 'DONE',
        status: 'failed',
        records_emitted: 0,
        error: {
          message: 'sign_in_probe_failed: probe page was refused',
          code: 'sign_in_probe_failed',
          retryable: false,
          recovery_hint: 'refresh_credentials'
        }
      }) + '\\n');
    }, 10);
  }
});
`,
        "utf-8"
      );

      try {
        let rejected: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          async () => {
            await runTestConnector({
              collectionMode: "full_refresh",
              connectorId,
              connectorPath,
              manifest: HUMAN_INTERACTION_MANIFEST,
              onInteraction: async () => new Promise(() => undefined),
              ownerToken,
              persistState: true,
              rsUrl: `http://localhost:${rsPort}`,
              state: null,
            });
          },
          (err) => {
            rejected = asRuntimeError(err);
            return true;
          }
        );
        assert.ok(rejected);
        // Still a protocol violation: the connector broke the INTERACTION wait.
        assert.equal(rejected.message, "Connector emitted DONE while waiting for INTERACTION_RESPONSE");
        assert.equal(rejected.failure_reason, "connector_protocol_violation");
        // But the connector's own cause is kept. Its recovery_hint is not:
        // the runtime terminated the child and owns the recovery action.
        assert.deepEqual(rejected.connector_error, {
          code: "sign_in_probe_failed",
          message: "sign_in_probe_failed: probe page was refused",
          retryable: false,
        });

        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(rejected))}/timeline`
        );
        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "expected run.failed for DONE emitted during an open interaction");
        assert.equal(failedEvent.data.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data.failure_message, "Connector emitted DONE while waiting for INTERACTION_RESPONSE");
        assert.equal(failedEvent.data.connector_error_message, "sign_in_probe_failed: probe page was refused");
        assert.equal(failedEvent.data.connector_error_code, "sign_in_probe_failed");
        const runFailedGap = ((failedEvent.data.known_gaps as Record<string, unknown>[] | undefined) || []).find(
          (gap) => gap.kind === "run_failed"
        );
        assert.ok(runFailedGap, "expected a run_failed known gap");
        assert.equal(runFailedGap.reason, "connector_protocol_violation");
        assert.notEqual(
          (runFailedGap.recovery_hint as { action?: string } | undefined)?.action,
          "refresh_credentials",
          "a protocol violation must not adopt the connector's recovery_hint"
        );
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  test(
    "runtime rejects invalid JSONL emitted while waiting for INTERACTION_RESPONSE and does not record completion artifacts",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort, HUMAN_INTERACTION_MANIFEST);
      const asUrl = `http://localhost:${asPort}`;

      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-int-blocked-invalid-jsonl-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
process.on('SIGTERM', () => process.exit(1));
const rl = createInterface({ input: process.stdin });
let started = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START' && !started) {
    started = true;
    process.stdout.write(JSON.stringify({
      type: 'INTERACTION',
      request_id: 'int_blocked_invalid_jsonl_1',
      kind: 'credentials',
      message: 'Enter password',
      schema: { type: 'object', properties: { password: { type: 'string', format: 'password' } }, required: ['password'] },
      timeout_seconds: 300
    }) + '\\n');
    setTimeout(() => {
      process.stdout.write('this is not valid jsonl while waiting\\n');
    }, 10);
  }
});
`,
        "utf-8"
      );

      try {
        let rejected: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          async () => {
            await runTestConnector({
              collectionMode: "full_refresh",
              connectorId,
              connectorPath,
              manifest: HUMAN_INTERACTION_MANIFEST,
              onInteraction: async () => new Promise(() => undefined),
              ownerToken,
              persistState: true,
              rsUrl: `http://localhost:${rsPort}`,
              state: null,
            });
          },
          (err) => {
            rejected = asRuntimeError(err);
            // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
            assert.match(rejected.message, /Connector emitted invalid JSONL while waiting for INTERACTION_RESPONSE:/);
            assert.equal(rejected.failure_reason, "connector_protocol_violation");
            assert.equal(checkpointSummaryOf(rejected).records_flushed, 0);
            assert.equal(checkpointSummaryOf(rejected).buffered_records_dropped, 0);
            assert.equal(checkpointSummaryOf(rejected).state_streams_staged, 0);
            assert.equal(checkpointSummaryOf(rejected).state_streams_committed, 0);
            assert.equal(checkpointSummaryOf(rejected).commit_status, "not_committed");
            return true;
          }
        );

        const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
        assert.ok(!state?.items, "blocked invalid JSONL should not stage or persist checkpoint state");

        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(rejected))}/timeline`
        );
        const runTypes = (runTimeline.data || []).map((event) => event.event_type);
        assert.ok(runTypes.includes("run.interaction_required"));
        assert.ok(!runTypes.includes("run.interaction_completed"));
        assert.ok(!runTypes.includes("run.completed"));
        assert.ok(runTypes.includes("run.failed"));

        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "expected run.failed event for blocked interaction invalid JSONL");
        assert.equal(failedEvent.data.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data.records_flushed, 0);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.state_streams_staged, 0);
        assert.equal(failedEvent.data.state_streams_committed, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  test("runtime returns INTERACTION timeout responses when the handler does not answer in time", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort, HUMAN_INTERACTION_MANIFEST);
    const asUrl = `http://localhost:${asPort}`;

    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-int-timeout-"));
    const connectorPath = join(tmpDir, "connector.mjs");
    writeFileSync(
      connectorPath,
      `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
let started = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START' && !started) {
    started = true;
    process.stdout.write(JSON.stringify({
      type: 'INTERACTION',
      request_id: 'int_timeout_1',
      kind: 'credentials',
      message: 'Enter password',
      schema: { type: 'object', properties: { password: { type: 'string', format: 'password' } }, required: ['password'] },
      timeout_seconds: 0.05
    }) + '\\n');
    return;
  }
  if (msg.type === 'INTERACTION_RESPONSE') {
    process.stdout.write(JSON.stringify({
      type: 'RECORD',
      stream: 'items',
      key: 'after_timeout',
      data: { id: 'after_timeout', value: msg.status },
      emitted_at: new Date().toISOString()
    }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'DONE', status: 'succeeded', records_emitted: 1 }) + '\\n');
    rl.close();
    process.exit(0);
  }
});
`,
      "utf-8"
    );

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: HUMAN_INTERACTION_MANIFEST,
        // biome-ignore lint/suspicious/useAwait: localized test assertion preserves its explicit contract.
        onInteraction: async (message: unknown) => {
          const msg = message as InteractionMessage;
          assert.equal(msg.request_id, "int_timeout_1");
          return new Promise(() => undefined);
        },
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      assert.equal(result.status, "succeeded");
      assert.equal(result.records_emitted, 1);

      const bodyRecords = await fetchRecords(rsPort, connectorId, ownerToken);
      const found = bodyRecords.find((record) => record.data?.id === "after_timeout");
      assert.ok(found, "connector should continue after receiving an INTERACTION timeout response");
      assert.equal(found.data.value, "timeout");

      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const interactionCompleted = (runTimeline.data || []).find(
        (event) => event.event_type === "run.interaction_completed"
      );
      assert.ok(interactionCompleted, "expected run.interaction_completed event");
      assert.equal(interactionCompleted.status, "timeout");
      assert.equal(interactionCompleted.data.status, "timeout");
    } finally {
      rmSync(tmpDir, { force: true, recursive: true });
      await closeServer(server);
    }
  });

  test("runtime returns INTERACTION cancelled responses when the handler aborts", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort, HUMAN_INTERACTION_MANIFEST);
    const asUrl = `http://localhost:${asPort}`;

    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-int-cancelled-"));
    const connectorPath = join(tmpDir, "connector.mjs");
    writeFileSync(
      connectorPath,
      `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
let started = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START' && !started) {
    started = true;
    process.stdout.write(JSON.stringify({
      type: 'INTERACTION',
      request_id: 'int_cancelled_1',
      kind: 'credentials',
      message: 'Enter password',
      schema: { type: 'object', properties: { password: { type: 'string', format: 'password' } }, required: ['password'] },
      timeout_seconds: 300
    }) + '\\n');
    return;
  }
  if (msg.type === 'INTERACTION_RESPONSE') {
    process.stdout.write(JSON.stringify({
      type: 'RECORD',
      stream: 'items',
      key: 'after_cancelled',
      data: { id: 'after_cancelled', value: msg.status },
      emitted_at: new Date().toISOString()
    }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'DONE', status: 'succeeded', records_emitted: 1 }) + '\\n');
    rl.close();
    process.exit(0);
  }
});
`,
      "utf-8"
    );

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: HUMAN_INTERACTION_MANIFEST,
        // biome-ignore lint/suspicious/useAwait: localized test assertion preserves its explicit contract.
        onInteraction: async (message: unknown) => {
          const msg = message as InteractionMessage;
          assert.equal(msg.request_id, "int_cancelled_1");
          throw new Error("user aborted interaction");
        },
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      assert.equal(result.status, "succeeded");
      assert.equal(result.records_emitted, 1);

      const bodyRecords = await fetchRecords(rsPort, connectorId, ownerToken);
      const found = bodyRecords.find((record) => record.data?.id === "after_cancelled");
      assert.ok(found, "connector should continue after receiving an INTERACTION cancelled response");
      assert.equal(found.data.value, "cancelled");

      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const interactionCompleted = (runTimeline.data || []).find(
        (event) => event.event_type === "run.interaction_completed"
      );
      assert.ok(interactionCompleted, "expected run.interaction_completed event");
      assert.equal(interactionCompleted.status, "cancelled");
      assert.equal(interactionCompleted.data.status, "cancelled");
    } finally {
      rmSync(tmpDir, { force: true, recursive: true });
      await closeServer(server);
    }
  });

  test(
    "invalid INTERACTION_RESPONSE envelopes fail the run and record an explicit runtime reason",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort, HUMAN_INTERACTION_MANIFEST);
      const asUrl = `http://localhost:${asPort}`;

      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-int-invalid-response-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
process.on('SIGTERM', () => process.exit(1));
const rl = createInterface({ input: process.stdin });
let started = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START' && !started) {
    started = true;
    process.stdout.write(JSON.stringify({
      type: 'INTERACTION',
      request_id: 'int_invalid_1',
      kind: 'credentials',
      message: 'Enter password',
      schema: { type: 'object', properties: { password: { type: 'string', format: 'password' } }, required: ['password'] },
      timeout_seconds: 300
    }) + '\\n');
  }
});
`,
        "utf-8"
      );

      try {
        let rejected: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          async () => {
            await runTestConnector({
              collectionMode: "full_refresh",
              connectorId,
              connectorPath,
              manifest: HUMAN_INTERACTION_MANIFEST,
              // biome-ignore lint/suspicious/useAwait: localized test assertion preserves its explicit contract.
              onInteraction: async (message: unknown) => {
                const msg = message as InteractionMessage;
                return {
                  request_id: msg.request_id,
                  status: "success",
                  type: "NOT_INTERACTION_RESPONSE",
                };
              },
              ownerToken,
              persistState: true,
              rsUrl: `http://localhost:${rsPort}`,
              state: null,
            });
          },
          (err) => {
            rejected = asRuntimeError(err);
            assert.equal(rejected.message, "Interaction handler returned an invalid INTERACTION_RESPONSE envelope");
            assert.equal(rejected.failure_reason, "interaction_handler_invalid_response");
            assert.ok(rejected.run_id, "rejected run should expose run_id for reference inspection");
            assert.ok(rejected.trace_id, "rejected run should expose trace_id for reference inspection");
            return true;
          }
        );

        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(rejected))}/timeline`
        );
        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "expected run.failed event for invalid interaction handler response");
        assert.equal(failedEvent.data.reason, "interaction_handler_invalid_response");
        assert.equal(failedEvent.data.records_flushed, 0);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
        assert.ok(
          !(runTimeline.data || []).some((event) => event.event_type === "run.interaction_completed"),
          "invalid handler responses should fail before interaction completion is recorded"
        );
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  test(
    "malformed INTERACTION envelopes fail the run before the interaction enters the durable timeline",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const asUrl = `http://localhost:${asPort}`;

      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-int-invalid-envelope-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
let started = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START' && !started) {
    started = true;
    process.stdout.write(JSON.stringify({
      type: 'INTERACTION',
      request_id: 'int_invalid_envelope',
      kind: 'mystery',
      message: 'This should fail before entering the run timeline',
      schema: { type: 'object' },
      timeout_seconds: 300
    }) + '\\n');
  }
});
`,
        "utf-8"
      );

      try {
        let rejected: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          async () => {
            await runTestConnector({
              collectionMode: "full_refresh",
              connectorId,
              connectorPath,
              manifest: MINIMAL_MANIFEST,
              onInteraction: async () => ({
                data: {},
                request_id: "int_invalid_envelope",
                status: "success",
                type: "INTERACTION_RESPONSE",
              }),
              ownerToken,
              persistState: true,
              rsUrl: `http://localhost:${rsPort}`,
              state: null,
            });
          },
          (err) => {
            rejected = asRuntimeError(err);
            assert.equal(rejected.failure_reason, "connector_protocol_violation");
            // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
            assert.match(rejected.message, /invalid INTERACTION.kind/);
            assert.equal(checkpointSummaryOf(rejected).records_flushed, 0);
            assert.equal(checkpointSummaryOf(rejected).buffered_records_dropped, 0);
            assert.equal(checkpointSummaryOf(rejected).state_streams_staged, 0);
            assert.equal(checkpointSummaryOf(rejected).state_streams_committed, 0);
            assert.equal(checkpointSummaryOf(rejected).commit_status, "not_committed");
            return true;
          }
        );

        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(rejected))}/timeline`
        );
        assert.ok(!(runTimeline.data || []).some((event) => event.event_type === "run.interaction_required"));
        assert.ok(!(runTimeline.data || []).some((event) => event.event_type === "run.interaction_completed"));

        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "expected run.failed event for malformed INTERACTION envelopes");
        assert.equal(failedEvent.data.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data.records_flushed, 0);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  test(
    "malformed INTERACTION timeout_seconds fail the run before the interaction enters the durable timeline",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const asUrl = `http://localhost:${asPort}`;

      const { connectorPath, cleanup } = createTestConnector([
        {
          kind: "manual_action",
          message: "This should fail before entering the durable interaction timeline",
          request_id: "int_invalid_timeout",
          timeout_seconds: 0,
          type: "INTERACTION",
        },
      ]);

      try {
        let rejected: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          async () => {
            await runTestConnector({
              collectionMode: "full_refresh",
              connectorId,
              connectorPath,
              manifest: MINIMAL_MANIFEST,
              onInteraction: async () => ({
                request_id: "int_invalid_timeout",
                status: "success",
                type: "INTERACTION_RESPONSE",
              }),
              ownerToken,
              persistState: true,
              rsUrl: `http://localhost:${rsPort}`,
              state: null,
            });
          },
          (err) => {
            rejected = asRuntimeError(err);
            assert.equal(rejected.failure_reason, "connector_protocol_violation");
            // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
            assert.match(rejected.message, /invalid INTERACTION\.timeout_seconds/);
            assert.equal(checkpointSummaryOf(rejected).records_flushed, 0);
            assert.equal(checkpointSummaryOf(rejected).buffered_records_dropped, 0);
            assert.equal(checkpointSummaryOf(rejected).state_streams_staged, 0);
            assert.equal(checkpointSummaryOf(rejected).state_streams_committed, 0);
            assert.equal(checkpointSummaryOf(rejected).commit_status, "not_committed");
            return true;
          }
        );

        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(rejected))}/timeline`
        );
        assert.ok(!(runTimeline.data || []).some((event) => event.event_type === "run.interaction_required"));
        assert.ok(!(runTimeline.data || []).some((event) => event.event_type === "run.interaction_completed"));

        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "expected run.failed event for malformed INTERACTION timeout_seconds");
        assert.equal(failedEvent.data.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data.records_flushed, 0);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
      } finally {
        cleanup();
        await closeServer(server);
      }
    }
  );

  test(
    "malformed INTERACTION schema values fail the run before the interaction enters the durable timeline",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const asUrl = `http://localhost:${asPort}`;

      const { connectorPath, cleanup } = createTestConnector([
        {
          kind: "manual_action",
          message: "This should fail before entering the durable interaction timeline",
          request_id: "int_invalid_schema",
          schema: ["not-an-object"],
          timeout_seconds: 300,
          type: "INTERACTION",
        },
      ]);

      try {
        let rejected: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          async () => {
            await runTestConnector({
              collectionMode: "full_refresh",
              connectorId,
              connectorPath,
              manifest: MINIMAL_MANIFEST,
              onInteraction: async () => ({
                request_id: "int_invalid_schema",
                status: "success",
                type: "INTERACTION_RESPONSE",
              }),
              ownerToken,
              persistState: true,
              rsUrl: `http://localhost:${rsPort}`,
              state: null,
            });
          },
          (err) => {
            rejected = asRuntimeError(err);
            assert.equal(rejected.failure_reason, "connector_protocol_violation");
            // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
            assert.match(rejected.message, /invalid INTERACTION\.schema/);
            assert.equal(checkpointSummaryOf(rejected).records_flushed, 0);
            assert.equal(checkpointSummaryOf(rejected).buffered_records_dropped, 0);
            assert.equal(checkpointSummaryOf(rejected).state_streams_staged, 0);
            assert.equal(checkpointSummaryOf(rejected).state_streams_committed, 0);
            assert.equal(checkpointSummaryOf(rejected).commit_status, "not_committed");
            return true;
          }
        );

        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(rejected))}/timeline`
        );
        assert.ok(!(runTimeline.data || []).some((event) => event.event_type === "run.interaction_required"));
        assert.ok(!(runTimeline.data || []).some((event) => event.event_type === "run.interaction_completed"));

        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "expected run.failed event for malformed INTERACTION schema values");
        assert.equal(failedEvent.data.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data.records_flushed, 0);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
      } finally {
        cleanup();
        await closeServer(server);
      }
    }
  );

  test("runtime rejects INTERACTION for undeclared streams as a protocol violation", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;

    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-int-undeclared-stream-"));
    const connectorPath = join(tmpDir, "connector.mjs");
    writeFileSync(
      connectorPath,
      `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
let started = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START' && !started) {
    started = true;
    process.stdout.write(JSON.stringify({
      type: 'INTERACTION',
      request_id: 'int_undeclared_stream',
      stream: 'ghost',
      kind: 'manual_action',
      message: 'This should fail before entering the durable interaction timeline',
      timeout_seconds: 300
    }) + '\\n');
  }
});
`,
      "utf-8"
    );

    try {
      let rejected: RuntimeRunConnectorError | undefined;
      await assert.rejects(
        async () => {
          await runTestConnector({
            collectionMode: "full_refresh",
            connectorId,
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({
              request_id: "int_undeclared_stream",
              status: "success",
              type: "INTERACTION_RESPONSE",
            }),
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            state: null,
          });
        },
        (err) => {
          rejected = asRuntimeError(err);
          assert.equal(rejected.failure_reason, "connector_protocol_violation");
          // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
          assert.match(rejected.message, /INTERACTION for undeclared stream/);
          assert.equal(checkpointSummaryOf(rejected).records_flushed, 0);
          assert.equal(checkpointSummaryOf(rejected).buffered_records_dropped, 0);
          assert.equal(checkpointSummaryOf(rejected).state_streams_staged, 0);
          assert.equal(checkpointSummaryOf(rejected).state_streams_committed, 0);
          assert.equal(checkpointSummaryOf(rejected).commit_status, "not_committed");
          return true;
        }
      );

      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(rejected))}/timeline`
      );
      assert.ok(!(runTimeline.data || []).some((event) => event.event_type === "run.interaction_required"));
      assert.ok(!(runTimeline.data || []).some((event) => event.event_type === "run.interaction_completed"));

      const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
      assert.ok(failedEvent, "expected run.failed event for undeclared-stream INTERACTION");
      assert.equal(failedEvent.data.reason, "connector_protocol_violation");
      assert.equal(failedEvent.data.records_flushed, 0);
      assert.equal(failedEvent.data.buffered_records_dropped, 0);
      assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
    } finally {
      rmSync(tmpDir, { force: true, recursive: true });
      await closeServer(server);
    }
  });

  test(
    "runtime rejects INTERACTION whose kind the manifest does not declare and records no interaction artifacts",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const asUrl = `http://localhost:${asPort}`;

      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-int-without-binding-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
let started = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START' && !started) {
    started = true;
    process.stdout.write(JSON.stringify({
      type: 'INTERACTION',
      request_id: 'int_without_binding',
      kind: 'credentials',
      message: 'Need a token',
      schema: { type: 'object', properties: { token: { type: 'string' } } }
    }) + '\\n');
  }
});
`,
        "utf8"
      );

      try {
        let rejected: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          async () => {
            await runTestConnector({
              collectionMode: "full_refresh",
              connectorId,
              connectorPath,
              manifest: MINIMAL_MANIFEST,
              onInteraction: null,
              ownerToken,
              persistState: true,
              rsUrl: `http://localhost:${rsPort}`,
              state: null,
            });
          },
          (err) => {
            rejected = asRuntimeError(err);
            assert.equal(rejected.failure_reason, "connector_protocol_violation");
            // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
            assert.match(
              rejected.message,
              /INTERACTION\.kind not declared in capabilities\.human_interaction: credentials/
            );
            assert.equal(checkpointSummaryOf(rejected).records_flushed, 0);
            assert.equal(checkpointSummaryOf(rejected).buffered_records_dropped, 0);
            assert.equal(checkpointSummaryOf(rejected).state_streams_staged, 0);
            assert.equal(checkpointSummaryOf(rejected).state_streams_committed, 0);
            assert.equal(checkpointSummaryOf(rejected).commit_status, "not_committed");
            return true;
          }
        );

        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(rejected))}/timeline`
        );
        const runTypes = (runTimeline.data || []).map((event) => event.event_type);
        assert.ok(!runTypes.includes("run.interaction_required"));
        assert.ok(!runTypes.includes("run.interaction_completed"));

        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(
          failedEvent,
          "run.failed should be emitted when INTERACTION names a kind the manifest does not declare"
        );
        assert.equal(failedEvent.data.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data.records_flushed, 0);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );
});
