// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";
import { cursorAuditFact } from "../runtime/cursor-audit-fact.ts";
import { runConnector } from "./helpers/run-bundled-connector.ts";
import { canonicalConnectorKey } from "../server/connector-key.ts";
import { startServer } from "../server/index.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { admitOwnerRunConnection } from "../server/stores/connector-instance-store.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";
import {
  SPOTIFY_CONNECTOR_KEY,
  TEST_DCR_INITIAL_ACCESS_TOKEN,
  asRecord,
  asRuntimeError,
  closeServer,
  fakeAdmitRunConnection,
  fetchJson,
  issueOwnerToken,
  requireRunId,
  runCli,
  type CloseableHttpServer,
  type RuntimeConnectorManifest,
  type RuntimeRunConnectorError,
  withHarness,
} from "./cli.fixture.ts";

const TOP_LEVEL_REGEX_90 = /State persistence failed for other_items: 500/;

// `http.createServer(...).address()` is `string | net.AddressInfo | null` —
// `null` only before `listen()` resolves and `string` only for a Unix
// socket path, neither of which this suite's `listen(0, ...)` usage
// produces (always a TCP ephemeral port).
function serverPort(server: { address: () => { port: number } | string | null }): number {
  const address = server.address();
  assert.ok(address && typeof address === "object", "expected an AddressInfo from a TCP listener");
  return address.port;
}

async function closeHttpServer(server: CloseableHttpServer) {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function materializeCliRunConnection(connectorId: string, ownerSubjectId = "cli_owner"): Promise<string> {
  const canonicalConnectorId = canonicalConnectorKey(connectorId) ?? connectorId;
  const namespace = await admitOwnerRunConnection({
    connectorId: canonicalConnectorId,
    connectorInstanceStore: createRequestConnectorInstanceStore(),
    ownerSubjectId,
  });
  return namespace.connectorInstanceId;
}

describe("PDPP CLI smoke", () => {
  test("run timeline keeps failed checkpoint artifacts inspectable", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      const connectorInstanceId = await materializeCliRunConnection(spotifyManifest.connector_id);
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-run-failed-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
        console.log(JSON.stringify({ type: 'RECORD', stream: 'top_artists', key: 'cli_run_failed', data: { id: 'cli_run_failed', name: 'CLI Failed Artist' }, emitted_at: '2026-04-18T00:00:00Z' }));
        console.log(JSON.stringify({ type: 'STATE', stream: 'top_artists', value: { cursor: 'cli_failed_cursor' } }));
        process.exit(1);
      `
      );

      const result = await runConnector({
        admitRunConnection: fakeAdmitRunConnection(),
        collectionMode: "incremental",
        connectorId: spotifyManifest.connector_id,
        connectorInstanceId,
        connectorPath,
        manifest: spotifyManifest as RuntimeConnectorManifest,
        ownerToken,
        rsUrl,
        state: null,
      });

      assert.ok(result.run_id, "failed run should expose run_id");

      const timeline = await runCli(["run", "timeline", requireRunId(result), "--as-url", asUrl, "--format", "json"]);
      assert.ok(timeline.json, "expected CLI --format json output to parse");

      assert.equal(timeline.json.object, "run_timeline");
      assert.equal(timeline.json.run_id, result.run_id);
      assert.ok(Array.isArray(timeline.json.data));

      const runStarted = (timeline.json.data || []).find((event) => event.event_type === "run.started");
      assert.ok(runStarted, "run timeline should include run.started for failed runs");
      assert.equal(runStarted.data?.collection_mode, "incremental");

      const stagedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.state_staged");
      assert.ok(stagedEvent, "run timeline should include run.state_staged for failed runs");

      const failedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.failed");
      assert.ok(failedEvent, "run timeline should include run.failed");
      assert.equal(failedEvent.data?.checkpoint_commit_status, "not_committed");
      assert.equal(failedEvent.data?.state_streams_staged, 1);
      assert.equal(failedEvent.data?.state_streams_committed, 0);

      const completedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.completed");
      assert.equal(completedEvent, undefined, "failed run timeline should not include run.completed");
      assert.equal(timeline.stderr, "");
    });
  });

  test("run timeline keeps runtime authentication failures from ingest inspectable", async () => {
    await withHarness(async ({ asUrl, spotifyManifest }) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-run-authentication-error-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;
  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'top_artists',
    key: 'cli_runtime_authentication_error',
    data: { id: 'cli_runtime_authentication_error', value: 'before auth failure' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'succeeded',
    records_emitted: 1,
  }) + '\\n');
  rl.close();
  process.exit(0);
});
      `,
        "utf8"
      );

      const rsServer = http.createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        if (req.method === "POST" && url.pathname === "/v1/ingest/top_artists") {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                message: "Invalid or expired token",
              },
            })
          );
          return;
        }

        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
      });

      try {
        await new Promise<void>((resolve) => rsServer.listen(0, () => resolve()));
        const rsPort = serverPort(rsServer);

        let rejected: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          async () => {
            await runConnector({
              admitRunConnection: fakeAdmitRunConnection(),
              collectionMode: "full_refresh",
              connectorId: spotifyManifest.connector_id,
              connectorPath,
              manifest: spotifyManifest as RuntimeConnectorManifest,
              ownerToken: "invalid_owner_token",
              rsUrl: `http://localhost:${rsPort}`,
              state: null,
            });
          },
          (err) => {
            rejected = asRuntimeError(err);
            assert.equal(rejected.failure_reason, "authentication_error");
            return true;
          }
        );

        const timeline = await runCli([
          "run",
          "timeline",
          requireRunId(rejected),
          "--as-url",
          asUrl,
          "--format",
          "json",
        ]);
        assert.ok(timeline.json, "expected CLI --format json output to parse");

        const failedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "run timeline should include run.failed for runtime authentication failures");
        assert.equal(asRecord(failedEvent.data?.source).kind, "connector");
        assert.equal(asRecord(failedEvent.data?.source).id, SPOTIFY_CONNECTOR_KEY);
        assert.equal(failedEvent.data?.reason, "authentication_error");
        assert.equal(failedEvent.data?.records_emitted, 1);
        assert.equal(failedEvent.data?.records_flushed, 0);
        assert.equal(failedEvent.data?.buffered_records_dropped, 1);
        assert.equal(failedEvent.data?.checkpoint_commit_status, "not_committed");
        assert.equal(timeline.stderr, "");
      } finally {
        await closeHttpServer(rsServer);
        rmSync(tmpDir, { force: true, recursive: true });
      }
    });
  });

  test("run timeline keeps runtime permission failures from state persistence inspectable", async () => {
    await withHarness(async ({ asUrl, spotifyManifest }) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-run-permission-error-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;
  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'top_artists',
    key: 'cli_runtime_permission_error',
    data: { id: 'cli_runtime_permission_error', value: 'before permission failure' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'STATE',
    stream: 'top_artists',
    cursor: { cursor: 'cli_runtime_permission_error_cursor' },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'succeeded',
    records_emitted: 1,
  }) + '\\n');
  rl.close();
  process.exit(0);
});
      `,
        "utf8"
      );

      const rsServer = http.createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        if (req.method === "POST" && url.pathname === "/v1/ingest/top_artists") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ records_accepted: 1, records_attempted: 1, records_rejected: 0, rejections: [] }));
          return;
        }

        if (req.method === "PUT" && url.pathname === `/v1/state/${encodeURIComponent(SPOTIFY_CONNECTOR_KEY)}`) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                message: "Owner token required",
              },
            })
          );
          return;
        }

        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
      });

      try {
        await new Promise<void>((resolve) => rsServer.listen(0, () => resolve()));
        const rsPort = serverPort(rsServer);

        let rejected: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          async () => {
            await runConnector({
              admitRunConnection: fakeAdmitRunConnection(),
              collectionMode: "incremental",
              connectorId: spotifyManifest.connector_id,
              connectorPath,
              manifest: spotifyManifest as RuntimeConnectorManifest,
              ownerToken: "client_token_instead_of_owner",
              persistState: true,
              rsUrl: `http://localhost:${rsPort}`,
              state: null,
            });
          },
          (err) => {
            rejected = asRuntimeError(err);
            assert.equal(rejected.failure_reason, "permission_error");
            return true;
          }
        );

        const timeline = await runCli([
          "run",
          "timeline",
          requireRunId(rejected),
          "--as-url",
          asUrl,
          "--format",
          "json",
        ]);
        assert.ok(timeline.json, "expected CLI --format json output to parse");

        const stagedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.state_staged");
        assert.ok(stagedEvent, "run timeline should include run.state_staged before runtime permission failures");

        const advancedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.state_advanced");
        assert.equal(advancedEvent, undefined, "runtime permission failures should not commit checkpoint state");

        const failedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "run timeline should include run.failed for runtime permission failures");
        assert.equal(asRecord(failedEvent.data?.source).kind, "connector");
        assert.equal(asRecord(failedEvent.data?.source).id, SPOTIFY_CONNECTOR_KEY);
        assert.equal(failedEvent.data?.reason, "permission_error");
        assert.equal(failedEvent.data?.records_emitted, 1);
        assert.equal(failedEvent.data?.records_flushed, 1);
        assert.equal(failedEvent.data?.buffered_records_dropped, 0);
        assert.equal(failedEvent.data?.checkpoint_commit_status, "not_committed");
        assert.equal(failedEvent.data?.state_streams_staged, 1);
        assert.equal(failedEvent.data?.state_streams_committed, 0);
        assert.equal(timeline.stderr, "");
      } finally {
        await closeHttpServer(rsServer);
        rmSync(tmpDir, { force: true, recursive: true });
      }
    });
  });

  test("run timeline keeps deterministic runtime connector_invalid failures inspectable", async () => {
    await withHarness(async ({ asUrl, spotifyManifest }) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-run-connector-invalid-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;
  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'top_artists',
    key: 'cli_runtime_connector_invalid',
    data: { id: 'cli_runtime_connector_invalid', value: 'before connector invalid' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'succeeded',
    records_emitted: 1,
  }) + '\\n');
  rl.close();
  process.exit(0);
});
      `,
        "utf8"
      );

      const rsServer = http.createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        if (req.method === "POST" && url.pathname === "/v1/ingest/top_artists") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                code: "connector_invalid",
                message: "Connector manifest is malformed",
                type: "invalid_request_error",
              },
            })
          );
          return;
        }

        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
      });

      try {
        await new Promise<void>((resolve) => rsServer.listen(0, () => resolve()));
        const rsPort = serverPort(rsServer);

        let rejected: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          async () => {
            await runConnector({
              admitRunConnection: fakeAdmitRunConnection(),
              collectionMode: "full_refresh",
              connectorId: spotifyManifest.connector_id,
              connectorPath,
              manifest: spotifyManifest as RuntimeConnectorManifest,
              ownerToken: "owner_token",
              rsUrl: `http://localhost:${rsPort}`,
              state: null,
            });
          },
          (err) => {
            rejected = asRuntimeError(err);
            assert.equal(rejected.failure_reason, "connector_invalid");
            return true;
          }
        );

        const timeline = await runCli([
          "run",
          "timeline",
          requireRunId(rejected),
          "--as-url",
          asUrl,
          "--format",
          "json",
        ]);
        assert.ok(timeline.json, "expected CLI --format json output to parse");

        const failedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(
          failedEvent,
          "run timeline should include run.failed for deterministic runtime connector_invalid failures"
        );
        assert.equal(asRecord(failedEvent.data?.source).kind, "connector");
        assert.equal(asRecord(failedEvent.data?.source).id, SPOTIFY_CONNECTOR_KEY);
        assert.equal(failedEvent.data?.reason, "connector_invalid");
        assert.equal(failedEvent.data?.records_emitted, 1);
        assert.equal(failedEvent.data?.records_flushed, 0);
        assert.equal(failedEvent.data?.buffered_records_dropped, 1);
        assert.equal(failedEvent.data?.checkpoint_commit_status, "not_committed");
        assert.equal(timeline.stderr, "");
      } finally {
        await closeHttpServer(rsServer);
        rmSync(tmpDir, { force: true, recursive: true });
      }
    });
  });

  test("run timeline keeps retryable runtime rate_limit_error failures inspectable", async () => {
    await withHarness(async ({ asUrl, spotifyManifest }) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-run-rate-limit-error-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;
  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'top_artists',
    key: 'cli_runtime_rate_limit_error',
    data: { id: 'cli_runtime_rate_limit_error', value: 'before rate limit' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'succeeded',
    records_emitted: 1,
  }) + '\\n');
  rl.close();
  process.exit(0);
});
      `,
        "utf8"
      );

      const rsServer = http.createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        if (req.method === "POST" && url.pathname === "/v1/ingest/top_artists") {
          res.writeHead(429, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                message: "Too many requests",
              },
            })
          );
          return;
        }

        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
      });

      try {
        await new Promise<void>((resolve) => rsServer.listen(0, () => resolve()));
        const rsPort = serverPort(rsServer);

        let rejected: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          async () => {
            await runConnector({
              admitRunConnection: fakeAdmitRunConnection(),
              collectionMode: "full_refresh",
              connectorId: spotifyManifest.connector_id,
              connectorPath,
              manifest: spotifyManifest as RuntimeConnectorManifest,
              ownerToken: "owner_token",
              rsUrl: `http://localhost:${rsPort}`,
              state: null,
            });
          },
          (err) => {
            rejected = asRuntimeError(err);
            assert.equal(rejected.failure_reason, "rate_limit_error");
            return true;
          }
        );

        const timeline = await runCli([
          "run",
          "timeline",
          requireRunId(rejected),
          "--as-url",
          asUrl,
          "--format",
          "json",
        ]);
        assert.ok(timeline.json, "expected CLI --format json output to parse");

        const failedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(
          failedEvent,
          "run timeline should include run.failed for retryable runtime rate_limit_error failures"
        );
        assert.equal(asRecord(failedEvent.data?.source).kind, "connector");
        assert.equal(asRecord(failedEvent.data?.source).id, SPOTIFY_CONNECTOR_KEY);
        assert.equal(failedEvent.data?.reason, "rate_limit_error");
        assert.equal(failedEvent.data?.records_emitted, 1);
        assert.equal(failedEvent.data?.records_flushed, 0);
        assert.equal(failedEvent.data?.buffered_records_dropped, 1);
        assert.equal(failedEvent.data?.checkpoint_commit_status, "not_committed");
        assert.equal(timeline.stderr, "");
      } finally {
        await closeHttpServer(rsServer);
        rmSync(tmpDir, { force: true, recursive: true });
      }
    });
  });

  test("run timeline keeps connector-declared terminal error details inspectable on failed runs", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-run-terminal-error-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;
  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'top_artists',
    key: 'cli_terminal_error',
    data: { id: 'cli_terminal_error', value: 'before terminal failure' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'failed',
    records_emitted: 1,
    error: { message: 'Remote provider rate limit', retryable: true },
  }) + '\\n');
  rl.close();
  process.exit(1);
});
      `,
        "utf8"
      );

      try {
        const result = await runConnector({
          admitRunConnection: fakeAdmitRunConnection(),
          collectionMode: "full_refresh",
          connectorId: spotifyManifest.connector_id,
          connectorPath,
          manifest: spotifyManifest as RuntimeConnectorManifest,
          onInteraction: async () => ({}),
          ownerToken,
          rsUrl,
          state: null,
        });

        assert.equal(result.status, "failed");
        assert.equal(result.terminal_reason, "connector_reported_failed");

        const timeline = await runCli(["run", "timeline", requireRunId(result), "--as-url", asUrl, "--format", "json"]);
        assert.ok(timeline.json, "expected CLI --format json output to parse");

        const failedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "run timeline should include run.failed for connector-declared failures");
        assert.equal(asRecord(failedEvent.data?.source).kind, "connector");
        assert.equal(asRecord(failedEvent.data?.source).id, SPOTIFY_CONNECTOR_KEY);
        assert.equal(failedEvent.data?.reason, "connector_reported_failed");
        assert.equal(failedEvent.data?.connector_error_message, "Remote provider rate limit");
        assert.equal(failedEvent.data?.connector_error_retryable, true);
        assert.equal(failedEvent.data?.checkpoint_commit_status, "not_committed");

        const completedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.completed");
        assert.equal(completedEvent, undefined, "connector-declared failed runs should not include run.completed");
        assert.equal(timeline.stderr, "");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
      }
    });
  });

  test(
    "run timeline keeps connector-declared terminal error details inspectable on cancelled runs",
    async () => {
      await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
        const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
        const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-run-terminal-cancelled-"));
        const connectorPath = join(tmpDir, "connector.mjs");
        writeFileSync(
          connectorPath,
          `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;
  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'top_artists',
    key: 'cli_terminal_cancelled',
    data: { id: 'cli_terminal_cancelled', value: 'before terminal cancellation' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'cancelled',
    records_emitted: 1,
    error: { message: 'User denied follow-up verification', retryable: false },
  }) + '\\n');
  rl.close();
  process.exit(1);
});
      `,
          "utf8"
        );

        try {
          const result = await runConnector({
            admitRunConnection: fakeAdmitRunConnection(),
            collectionMode: "full_refresh",
            connectorId: spotifyManifest.connector_id,
            connectorPath,
            manifest: spotifyManifest as RuntimeConnectorManifest,
            onInteraction: async () => ({}),
            ownerToken,
            rsUrl,
            state: null,
          });

          assert.equal(result.status, "cancelled");
          assert.equal(result.terminal_reason, "connector_reported_cancelled");

          const timeline = await runCli([
            "run",
            "timeline",
            requireRunId(result),
            "--as-url",
            asUrl,
            "--format",
            "json",
          ]);
          assert.ok(timeline.json, "expected CLI --format json output to parse");

          const failedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.failed");
          assert.ok(failedEvent, "run timeline should include run.failed for connector-declared cancellations");
          assert.equal(failedEvent.status, "cancelled");
          assert.equal(asRecord(failedEvent.data?.source).kind, "connector");
          assert.equal(asRecord(failedEvent.data?.source).id, SPOTIFY_CONNECTOR_KEY);
          assert.equal(failedEvent.data?.reason, "connector_reported_cancelled");
          assert.equal(failedEvent.data?.connector_error_message, "User denied follow-up verification");
          assert.equal(failedEvent.data?.connector_error_retryable, false);
          assert.equal(failedEvent.data?.checkpoint_commit_status, "not_committed");

          const completedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.completed");
          assert.equal(completedEvent, undefined, "connector-declared cancelled runs should not include run.completed");
          assert.equal(timeline.stderr, "");
        } finally {
          rmSync(tmpDir, { force: true, recursive: true });
        }
      });
    }
  );

  test("run timeline keeps terminal counter mismatch protocol-violation details inspectable", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-run-terminal-counter-mismatch-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;
  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'top_artists',
    key: 'cli_terminal_counter_mismatch',
    data: { id: 'cli_terminal_counter_mismatch', value: 'before mismatch' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'STATE',
    stream: 'top_artists',
    cursor: { cursor: 'cli_terminal_counter_mismatch_cursor' },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'succeeded',
    records_emitted: 2,
  }) + '\\n');
  rl.close();
  process.exit(0);
});
      `,
        "utf8"
      );

      try {
        let rejected: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          async () => {
            await runConnector({
              admitRunConnection: fakeAdmitRunConnection(),
              collectionMode: "incremental",
              connectorId: spotifyManifest.connector_id,
              connectorPath,
              manifest: spotifyManifest as RuntimeConnectorManifest,
              onInteraction: async () => ({}),
              ownerToken,
              persistState: true,
              rsUrl,
              state: null,
            });
          },
          (err) => {
            rejected = asRuntimeError(err);
            assert.equal(rejected.failure_reason, "connector_protocol_violation");
            assert.equal(rejected.terminal_reason, "connector_protocol_violation");
            return true;
          }
        );

        const timeline = await runCli([
          "run",
          "timeline",
          requireRunId(rejected),
          "--as-url",
          asUrl,
          "--format",
          "json",
        ]);
        assert.ok(timeline.json, "expected CLI --format json output to parse");

        const stagedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.state_staged");
        assert.ok(stagedEvent, "run timeline should include run.state_staged before terminal counter mismatch failure");

        const advancedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.state_advanced");
        assert.equal(advancedEvent, undefined, "terminal counter mismatch should not commit checkpoint state");

        const failedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "run timeline should include run.failed for terminal counter mismatch");
        assert.equal(asRecord(failedEvent.data?.source).kind, "connector");
        assert.equal(asRecord(failedEvent.data?.source).id, SPOTIFY_CONNECTOR_KEY);
        assert.equal(failedEvent.data?.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data?.records_emitted, 1);
        assert.equal(failedEvent.data?.reported_records_emitted, 2);
        assert.equal(failedEvent.data?.records_flushed, 1);
        assert.equal(failedEvent.data?.checkpoint_commit_status, "not_committed");
        assert.equal(failedEvent.data?.state_streams_staged, 1);
        assert.equal(failedEvent.data?.state_streams_committed, 0);
        assert.equal(timeline.stderr, "");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
      }
    });
  });

  test("run timeline keeps invalid DONE status protocol violations inspectable", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-run-invalid-done-status-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;
  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'top_artists',
    key: 'cli_invalid_done_status',
    data: { id: 'cli_invalid_done_status', value: 'before invalid done status' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'STATE',
    stream: 'top_artists',
    cursor: { cursor: 'cli_invalid_done_status_cursor' },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'mystery',
    records_emitted: 1,
  }) + '\\n');
  rl.close();
  process.exit(1);
});
      `,
        "utf8"
      );

      try {
        let rejected: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          async () => {
            await runConnector({
              admitRunConnection: fakeAdmitRunConnection(),
              collectionMode: "incremental",
              connectorId: spotifyManifest.connector_id,
              connectorPath,
              manifest: spotifyManifest as RuntimeConnectorManifest,
              onInteraction: async () => ({}),
              ownerToken,
              persistState: true,
              rsUrl,
              state: null,
            });
          },
          (err) => {
            rejected = asRuntimeError(err);
            assert.equal(rejected.failure_reason, "connector_protocol_violation");
            return true;
          }
        );

        const timeline = await runCli([
          "run",
          "timeline",
          requireRunId(rejected),
          "--as-url",
          asUrl,
          "--format",
          "json",
        ]);
        assert.ok(timeline.json, "expected CLI --format json output to parse");

        const stagedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.state_staged");
        assert.ok(stagedEvent, "run timeline should include run.state_staged before invalid DONE.status failure");

        const advancedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.state_advanced");
        assert.equal(advancedEvent, undefined, "invalid DONE.status should not commit checkpoint state");

        const completedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.completed");
        assert.equal(completedEvent, undefined, "invalid DONE.status should not emit run.completed");

        const failedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "run timeline should include run.failed for invalid DONE.status");
        assert.equal(asRecord(failedEvent.data?.source).kind, "connector");
        assert.equal(asRecord(failedEvent.data?.source).id, SPOTIFY_CONNECTOR_KEY);
        assert.equal(failedEvent.data?.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data?.records_emitted, 1);
        assert.equal(failedEvent.data?.records_flushed, 1);
        assert.equal(failedEvent.data?.buffered_records_dropped, 0);
        assert.equal(failedEvent.data?.state_streams_staged, 1);
        assert.equal(failedEvent.data?.state_streams_committed, 0);
        assert.equal(failedEvent.data?.checkpoint_commit_status, "not_committed");
        assert.equal(timeline.stderr, "");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
      }
    });
  });

  test("run timeline keeps DONE and exit-code mismatch protocol violations inspectable", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      const scenarios = [
        {
          doneStatus: "succeeded",
          exitCode: 1,
          expectedExitCode: 1,
          name: "DONE(succeeded) exiting non-zero",
          recordKey: "cli_done_succeeded_exit_mismatch",
          recordsEmitted: 1,
          tmpPrefix: "pdpp-cli-run-done-succeeded-exit-mismatch-",
        },
        {
          doneStatus: "failed",
          exitCode: 0,
          expectedExitCode: 0,
          name: "DONE(failed) exiting zero",
          recordKey: "cli_done_failed_exit_mismatch",
          recordsEmitted: 1,
          tmpPrefix: "pdpp-cli-run-done-failed-exit-mismatch-",
        },
      ];

      for await (const scenario of scenarios) {
        const tmpDir = mkdtempSync(join(tmpdir(), scenario.tmpPrefix));
        const connectorPath = join(tmpDir, "connector.mjs");
        writeFileSync(
          connectorPath,
          `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;
  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'top_artists',
    key: '${scenario.recordKey}',
    data: { id: '${scenario.recordKey}', value: 'before exit mismatch' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'STATE',
    stream: 'top_artists',
    cursor: { cursor: '${scenario.recordKey}_cursor' },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: '${scenario.doneStatus}',
    records_emitted: ${scenario.recordsEmitted},
  }) + '\\n');
  rl.close();
  process.exit(${scenario.exitCode});
});
        `,
          "utf8"
        );

        try {
          let rejected: RuntimeRunConnectorError | undefined;
          await assert.rejects(
            async () => {
              await runConnector({
                admitRunConnection: fakeAdmitRunConnection(),
                collectionMode: "incremental",
                connectorId: spotifyManifest.connector_id,
                connectorPath,
                manifest: spotifyManifest as RuntimeConnectorManifest,
                onInteraction: async () => ({}),
                ownerToken,
                persistState: true,
                rsUrl,
                state: null,
              });
            },
            (err) => {
              rejected = asRuntimeError(err);
              assert.equal(rejected.failure_reason, "connector_protocol_violation");
              return true;
            }
          );

          const timeline = await runCli([
            "run",
            "timeline",
            requireRunId(rejected),
            "--as-url",
            asUrl,
            "--format",
            "json",
          ]);
          assert.ok(timeline.json, "expected CLI --format json output to parse");

          const stagedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.state_staged");
          assert.ok(stagedEvent, `run timeline should include run.state_staged for ${scenario.name}`);

          const advancedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.state_advanced");
          assert.equal(advancedEvent, undefined, `${scenario.name} should not commit checkpoint state`);

          const completedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.completed");
          assert.equal(completedEvent, undefined, `${scenario.name} should not emit run.completed`);

          const failedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.failed");
          assert.ok(failedEvent, `run timeline should include run.failed for ${scenario.name}`);
          assert.equal(asRecord(failedEvent.data?.source).kind, "connector");
          assert.equal(asRecord(failedEvent.data?.source).id, SPOTIFY_CONNECTOR_KEY);
          assert.equal(failedEvent.data?.reason, "connector_protocol_violation");
          assert.equal(failedEvent.data?.exit_code, scenario.expectedExitCode);
          assert.equal(failedEvent.data?.records_flushed, 1);
          assert.equal(failedEvent.data?.buffered_records_dropped, 0);
          assert.equal(failedEvent.data?.state_streams_staged, 1);
          assert.equal(failedEvent.data?.state_streams_committed, 0);
          assert.equal(failedEvent.data?.checkpoint_commit_status, "not_committed");
          assert.equal(timeline.stderr, "");
        } finally {
          rmSync(tmpDir, { force: true, recursive: true });
        }
      }
    });
  });

  test(
    "run timeline keeps contradictory success-terminal error violations inspectable without surfacing connector error details",
    async () => {
      await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
        const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
        const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-run-done-succeeded-error-"));
        const connectorPath = join(tmpDir, "connector.mjs");
        writeFileSync(
          connectorPath,
          `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;
  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'succeeded',
    records_emitted: 0,
    error: { message: 'should_not_be_allowed', retryable: true },
  }) + '\\n');
  rl.close();
  process.exit(0);
});
      `,
          "utf8"
        );

        try {
          let rejected: RuntimeRunConnectorError | undefined;
          await assert.rejects(
            async () => {
              await runConnector({
                admitRunConnection: fakeAdmitRunConnection(),
                collectionMode: "full_refresh",
                connectorId: spotifyManifest.connector_id,
                connectorPath,
                manifest: spotifyManifest as RuntimeConnectorManifest,
                onInteraction: async () => ({}),
                ownerToken,
                rsUrl,
                state: null,
              });
            },
            (err) => {
              rejected = asRuntimeError(err);
              assert.equal(rejected.failure_reason, "connector_protocol_violation");
              return true;
            }
          );

          const timeline = await runCli([
            "run",
            "timeline",
            requireRunId(rejected),
            "--as-url",
            asUrl,
            "--format",
            "json",
          ]);
          assert.ok(timeline.json, "expected CLI --format json output to parse");

          const completedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.completed");
          assert.equal(
            completedEvent,
            undefined,
            "contradictory success-terminal errors should not emit run.completed"
          );

          const failedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.failed");
          assert.ok(failedEvent, "run timeline should include run.failed for contradictory success-terminal errors");
          assert.equal(asRecord(failedEvent.data?.source).kind, "connector");
          assert.equal(asRecord(failedEvent.data?.source).id, SPOTIFY_CONNECTOR_KEY);
          assert.equal(failedEvent.data?.reason, "connector_protocol_violation");
          assert.equal(failedEvent.data?.checkpoint_commit_status, "not_committed");
          assert.ok(
            !("connector_error_message" in failedEvent.data),
            "protocol-violation timeline should not surface contradictory DONE.error details"
          );
          assert.ok(
            !("connector_error_retryable" in failedEvent.data),
            "protocol-violation timeline should not surface contradictory DONE.error details"
          );
          assert.equal(timeline.stderr, "");
        } finally {
          rmSync(tmpDir, { force: true, recursive: true });
        }
      });
    }
  );

  test("run timeline keeps post-DONE protocol violations inspectable without completed artifacts", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-run-post-done-violation-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;
  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'top_artists',
    key: 'cli_post_done_violation_before',
    data: { id: 'cli_post_done_violation_before', value: 'before_done' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'STATE',
    stream: 'top_artists',
    cursor: { cursor: 'cli_post_done_violation_cursor' },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'succeeded',
    records_emitted: 1,
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'top_artists',
    key: 'cli_post_done_violation_after',
    data: { id: 'cli_post_done_violation_after', value: 'after_done' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  rl.close();
  process.exit(0);
});
      `,
        "utf8"
      );

      try {
        let rejected: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          async () => {
            await runConnector({
              admitRunConnection: fakeAdmitRunConnection(),
              collectionMode: "incremental",
              connectorId: spotifyManifest.connector_id,
              connectorPath,
              manifest: spotifyManifest as RuntimeConnectorManifest,
              onInteraction: async () => ({}),
              ownerToken,
              persistState: true,
              rsUrl,
              state: null,
            });
          },
          (err) => {
            rejected = asRuntimeError(err);
            assert.equal(rejected.failure_reason, "connector_protocol_violation");
            return true;
          }
        );

        const timeline = await runCli([
          "run",
          "timeline",
          requireRunId(rejected),
          "--as-url",
          asUrl,
          "--format",
          "json",
        ]);
        assert.ok(timeline.json, "expected CLI --format json output to parse");

        const stagedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.state_staged");
        assert.ok(stagedEvent, "run timeline should include run.state_staged before post-DONE protocol failure");

        const advancedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.state_advanced");
        assert.equal(advancedEvent, undefined, "post-DONE protocol violation should not commit checkpoint state");

        const completedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.completed");
        assert.equal(completedEvent, undefined, "post-DONE protocol violation should not leave a completed artifact");

        const failedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "run timeline should include run.failed for post-DONE protocol violations");
        assert.equal(asRecord(failedEvent.data?.source).kind, "connector");
        assert.equal(asRecord(failedEvent.data?.source).id, SPOTIFY_CONNECTOR_KEY);
        assert.equal(failedEvent.data?.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data?.records_flushed, 1);
        assert.equal(failedEvent.data?.buffered_records_dropped, 0);
        assert.equal(failedEvent.data?.state_streams_staged, 1);
        assert.equal(failedEvent.data?.state_streams_committed, 0);
        assert.equal(failedEvent.data?.checkpoint_commit_status, "not_committed");
        assert.equal(timeline.stderr, "");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
      }
    });
  });

  test("run timeline keeps partial checkpoint commit artifacts inspectable", async () => {
    const manifest = {
      connector_id: "cli-run-partial-checkpoint-test",
      connector_key: "cli-run-partial-checkpoint-test",
      source_declaration: {
        declaration_version: "cli-run-partial-checkpoint-test-v1",
        display: { name: "CLI Run Partial Checkpoint Test" },
        extensions: {},
        protocol_version: "0.1.0",
        publisher: { id: "https://publishers.example/pdpp-test" },
        source: { id: "https://registry.pdpp.dev/connectors/cli-run-partial-checkpoint-test", kind: "connector" },
        streams: [
          {
            name: "items",
            primary_key: ["id"],
            schema: {
              properties: {
                id: { type: "string" },
                value: { type: "string" },
              },
              required: ["id"],
              type: "object",
            },
            selection: { fields: true, resources: true },
            semantics: "mutable_state",
          },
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
            selection: { fields: true, resources: true },
            semantics: "mutable_state",
          },
        ],
      },
      streams: [
        {
          name: "items",
          primary_key: ["id"],
          schema: {
            properties: {
              id: { type: "string" },
              value: { type: "string" },
            },
            required: ["id"],
            type: "object",
          },
          selection: { fields: true, resources: true },
          semantics: "mutable_state",
        },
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
          selection: { fields: true, resources: true },
          semantics: "mutable_state",
        },
      ],
      version: "0.1.0",
    };
    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-run-partial-checkpoint-"));
    const connectorPath = join(tmpDir, "connector.mjs");
    writeFileSync(
      connectorPath,
      `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;
  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'items',
    key: 'partial_checkpoint_item',
    data: { id: 'partial_checkpoint_item', value: 'items value' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'STATE',
    stream: 'items',
    cursor: { cursor: 'items_cursor_partial_commit' },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'other_items',
    key: 'partial_checkpoint_other_item',
    data: { id: 'partial_checkpoint_other_item', value: 'other value' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'STATE',
    stream: 'other_items',
    cursor: { cursor: 'other_items_cursor_partial_commit' },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'succeeded',
    records_emitted: 2,
  }) + '\\n');
  rl.close();
  process.exit(0);
});
`,
      "utf8"
    );

    const server = await startServer({
      ownerAuthSubjectId: "cli_owner",
      asPort: 0,
      dbPath: ":memory:",
      dynamicClientRegistrationInitialAccessTokens: [TEST_DCR_INITIAL_ACCESS_TOKEN],
      preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
      quiet: true,
      rsPort: 0,
      ...TEST_INTROSPECTION_SERVER_OPTS,
    });
    const asUrl = `http://localhost:${server.asPort}`;
    const committedState: unknown[] = [];
    let stateWriteCount = 0;
    const rsServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "POST" && url.pathname.startsWith("/v1/ingest/")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ records_accepted: 1, records_attempted: 1, records_rejected: 0, rejections: [] }));
        return;
      }

      if (req.method === "PUT" && url.pathname === `/v1/state/${encodeURIComponent(canonicalConnectorKey(manifest.connector_id) ?? manifest.connector_id)}`) {
        let body = "";
        for await (const chunk of req) {
          body += chunk;
        }
        stateWriteCount += 1;
        const payload = JSON.parse(body || "{}");
        if (stateWriteCount === 1) {
          committedState.push(payload.state);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "simulated_state_write_failure" }));
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });

    try {
      await new Promise<void>((resolve) => rsServer.listen(0, () => resolve()));
      const rsPort = serverPort(rsServer);

      const registerResp = await fetchJson(`${asUrl}/connectors`, {
        body: JSON.stringify(manifest),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(registerResp.status, 201);

      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      let rejected: RuntimeRunConnectorError | undefined;
      await assert.rejects(
        async () => {
          await runConnector({
            admitRunConnection: fakeAdmitRunConnection(),
            collectionMode: "incremental",
            connectorId: manifest.connector_id,
            connectorPath,
            manifest: manifest as RuntimeConnectorManifest,
            onInteraction: async () => ({}),
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            state: null,
          });
        },
        (err) => {
          rejected = asRuntimeError(err);
          assert.equal(rejected.failure_reason, "runtime_error");
          assert.ok(rejected.checkpoint_summary, "expected checkpoint_summary on the rejected run");
          assert.equal(rejected.checkpoint_summary.state_streams_staged, 2);
          assert.equal(rejected.checkpoint_summary.state_streams_committed, 1);
          return true;
        }
      );

      assert.deepEqual(committedState, [{ items: { cursor: "items_cursor_partial_commit" } }]);
      assert.ok(rejected?.run_id, "partial checkpoint failure should expose run_id");

      const timeline = await runCli(["run", "timeline", requireRunId(rejected), "--as-url", asUrl, "--format", "json"]);
      assert.ok(timeline.json, "expected CLI --format json output to parse");

      assert.equal(timeline.json.object, "run_timeline");
      assert.equal(timeline.json.run_id, requireRunId(rejected));

      const advancedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.state_advanced");
      assert.ok(advancedEvent, "run timeline should include run.state_advanced for the committed stream");
      assert.equal(advancedEvent.stream_id, "items");
      assert.equal(advancedEvent.data?.state_streams_committed, 1);

      const commitFailedEvent = (timeline.json.data || []).find(
        (event) => event.event_type === "run.state_commit_failed"
      );
      assert.ok(commitFailedEvent, "run timeline should include run.state_commit_failed");
      assert.equal(commitFailedEvent.stream_id, "other_items");
      assert.equal("cursor" in (commitFailedEvent.data ?? {}), false, "commit-failed event must not embed the full cursor");
      assert.deepEqual(
        { cursor_bytes: commitFailedEvent.data?.cursor_bytes, cursor_sha256: commitFailedEvent.data?.cursor_sha256 },
        cursorAuditFact({ cursor: "other_items_cursor_partial_commit" })
      );
      assert.equal(commitFailedEvent.data?.state_streams_staged, 2);
      assert.equal(commitFailedEvent.data?.state_streams_committed, 1);
      assert.match(String(commitFailedEvent.data?.error_message ?? ""), TOP_LEVEL_REGEX_90);

      const failedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.failed");
      assert.ok(failedEvent, "run timeline should include run.failed for partial checkpoint failures");
      assert.equal(failedEvent.data?.reason, "runtime_error");
      assert.equal(failedEvent.data?.checkpoint_commit_status, "partially_committed");
      assert.equal(failedEvent.data?.state_streams_staged, 2);
      assert.equal(failedEvent.data?.state_streams_committed, 1);
      assert.equal(timeline.stderr, "");
    } finally {
      rmSync(tmpDir, { force: true, recursive: true });
      await closeHttpServer(rsServer);
      await closeServer(server);
    }
  });
});
