// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";
import { runConnector } from "./helpers/run-bundled-connector.ts";
import {
  SPOTIFY_CONNECTOR_KEY,
  asRecord,
  asRuntimeError,
  fakeAdmitRunConnection,
  issueOwnerToken,
  requireRunId,
  runCli,
  runCliSpawned,
  seedSpotify,
  type RuntimeConnectorManifest,
  type RuntimeRunConnectorError,
  withHarness,
} from "./cli.fixture.ts";

const TOP_LEVEL_REGEX_84 = /invalid INTERACTION.kind/;
const TOP_LEVEL_REGEX_85 = /invalid INTERACTION\.schema/;
const TOP_LEVEL_REGEX_86 = /invalid PROGRESS\.total/;
const TOP_LEVEL_REGEX_87 = /PROGRESS for undeclared stream/;
const TOP_LEVEL_REGEX_88 = /SKIP_RESULT for undeclared stream/;
const TOP_LEVEL_REGEX_89 = /Connector emitted invalid JSONL while waiting for INTERACTION_RESPONSE:/;

describe("PDPP CLI smoke", () => {
  test("run timeline keeps successful checkpointed run artifacts inspectable", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      const result = await seedSpotify(rsUrl, spotifyManifest, ownerToken);

      assert.ok(result.run_id, "seed run should expose run_id");

      const timeline = await runCliSpawned(["run", "timeline", requireRunId(result), "--rs-url", rsUrl, "--format", "json"]);
      assert.ok(timeline.json, "expected CLI --format json output to parse");

      assert.equal(timeline.json.object, "run_timeline");
      assert.equal(timeline.json.run_id, result.run_id);
      assert.ok(Array.isArray(timeline.json.data));

      const runStarted = (timeline.json.data || []).find((event) => event.event_type === "run.started");
      assert.ok(runStarted, "run timeline should include run.started");
      assert.equal(runStarted.data?.collection_mode, "full_refresh");
      assert.equal(runStarted.data?.state_commit_intent, "commit_on_success");
      assert.deepEqual(runStarted.data?.scope_streams, ["top_artists", "saved_tracks", "recently_played"]);

      const stagedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.state_staged");
      assert.ok(stagedEvent, "run timeline should include run.state_staged");
      assert.equal(stagedEvent.data?.checkpoint_mode, "checkpointed_streaming");

      const advancedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.state_advanced");
      assert.ok(advancedEvent, "run timeline should include run.state_advanced");

      const progressEvent = (timeline.json.data || []).find((event) => event.event_type === "run.progress_reported");
      assert.ok(progressEvent, "run timeline should include run.progress_reported");

      const completedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.completed");
      assert.ok(completedEvent, "run timeline should include run.completed");
      assert.equal(completedEvent.data?.checkpoint_commit_status, "committed");
      assert.equal(completedEvent.data?.buffered_records_dropped, 0);
      assert.equal(timeline.stderr, "");
    });
  });

  test("run timeline can discover the AS from PDPP_RS_URL", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      const result = await seedSpotify(rsUrl, spotifyManifest, ownerToken);

      const timeline = await runCli(["run", "timeline", requireRunId(result), "--format", "json"], {
        PDPP_RS_URL: rsUrl,
      });
      assert.ok(timeline.json, "expected CLI --format json output to parse");

      assert.equal(timeline.json.object, "run_timeline");
      assert.equal(timeline.json.run_id, result.run_id);
      assert.ok((timeline.json.data || []).some((event) => event.event_type === "run.completed"));
      assert.equal(timeline.stderr, "");
    });
  });

  test("run timeline keeps skipped-stream artifacts inspectable", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-run-skipped-stream-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
        console.log(JSON.stringify({
          type: 'SKIP_RESULT',
          stream: 'saved_tracks',
          reason: 'rate_limited',
          message: 'Platform returned 429',
        }));
        console.log(JSON.stringify({ type: 'DONE', status: 'succeeded', records_emitted: 0 }));
      `
      );

      try {
        const result = await runConnector({
          admitRunConnection: fakeAdmitRunConnection(),
          collectionMode: "full_refresh",
          connectorId: spotifyManifest.connector_id,
          connectorPath,
          manifest: spotifyManifest as RuntimeConnectorManifest,
          ownerToken,
          rsUrl,
          state: null,
        });

        assert.ok(result.run_id, "skip-only run should expose run_id");

        const timeline = await runCli(["run", "timeline", requireRunId(result), "--as-url", asUrl, "--format", "json"]);
        assert.ok(timeline.json, "expected CLI --format json output to parse");

        assert.equal(timeline.json.object, "run_timeline");
        assert.equal(timeline.json.run_id, result.run_id);

        const skippedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.stream_skipped");
        assert.ok(skippedEvent, "run timeline should include run.stream_skipped");
        assert.equal(skippedEvent.status, "skipped");
        assert.equal(skippedEvent.stream_id, "saved_tracks");
        assert.equal(asRecord(skippedEvent.data?.source).kind, "connector");
        assert.equal(asRecord(skippedEvent.data?.source).id, SPOTIFY_CONNECTOR_KEY);
        assert.equal(skippedEvent.data?.reason, "rate_limited");
        assert.equal(skippedEvent.data?.message, "Platform returned 429");

        const completedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.completed");
        assert.ok(completedEvent, "run timeline should still include run.completed");
        assert.equal(completedEvent.data?.checkpoint_commit_status, "committed");
        assert.equal(timeline.stderr, "");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
      }
    });
  });

  test("run timeline keeps interaction artifacts inspectable without leaking response secrets", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-run-interaction-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START') {
    process.stdout.write(JSON.stringify({
      type: 'INTERACTION',
      request_id: 'cli_run_interaction',
      stream: 'saved_tracks',
      kind: 'credentials',
      message: 'Need a platform token',
      schema: {
        type: 'object',
        properties: {
          token: { type: 'string', format: 'password' },
        },
        required: ['token'],
      },
      timeout_seconds: 30,
    }) + '\\n');
    return;
  }
  if (msg.type === 'INTERACTION_RESPONSE') {
    process.stdout.write(JSON.stringify({ type: 'DONE', status: 'succeeded', records_emitted: 0 }) + '\\n');
    rl.close();
    process.exit(0);
  }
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
          onInteraction: async (message: unknown) => ({
            data: { token: "super_secret_token" },
            request_id: (message as { request_id?: string }).request_id,
            status: "success",
            type: "INTERACTION_RESPONSE",
          }),
          ownerToken,
          rsUrl,
          state: null,
        });

        assert.ok(result.run_id, "interaction run should expose run_id");

        const timeline = await runCli(["run", "timeline", requireRunId(result), "--as-url", asUrl, "--format", "json"]);
        assert.ok(timeline.json, "expected CLI --format json output to parse");

        assert.equal(timeline.json.object, "run_timeline");
        assert.equal(timeline.json.run_id, result.run_id);

        const interactionRequired = (timeline.json.data || []).find(
          (event) => event.event_type === "run.interaction_required"
        );
        assert.ok(interactionRequired, "run timeline should include run.interaction_required");
        assert.equal(asRecord(interactionRequired.data?.source).kind, "connector");
        assert.equal(asRecord(interactionRequired.data?.source).id, SPOTIFY_CONNECTOR_KEY);
        assert.equal(interactionRequired.data?.kind, "credentials");
        assert.equal(interactionRequired.data?.stream, "saved_tracks");

        const interactionCompleted = (timeline.json.data || []).find(
          (event) => event.event_type === "run.interaction_completed"
        );
        assert.ok(interactionCompleted, "run timeline should include run.interaction_completed");
        assert.equal(interactionCompleted.data?.status, "success");
        assert.equal(interactionCompleted.data?.stream, "saved_tracks");

        const serializedTimeline = JSON.stringify(timeline.json);
        assert.ok(
          !serializedTimeline.includes("super_secret_token"),
          "run timeline should not persist interaction response secrets"
        );
        assert.equal(timeline.stderr, "");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
      }
    });
  });

  test("run timeline keeps interaction timeout artifacts inspectable", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-run-interaction-timeout-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START') {
    process.stdout.write(JSON.stringify({
      type: 'INTERACTION',
      request_id: 'cli_run_interaction_timeout',
      stream: 'saved_tracks',
      kind: 'credentials',
      message: 'Need a platform token',
      schema: {
        type: 'object',
        properties: {
          token: { type: 'string', format: 'password' },
        },
        required: ['token'],
      },
      timeout_seconds: 0.05,
    }) + '\\n');
    return;
  }
  if (msg.type === 'INTERACTION_RESPONSE') {
    process.stdout.write(JSON.stringify({ type: 'DONE', status: 'succeeded', records_emitted: 0 }) + '\\n');
    rl.close();
    process.exit(0);
  }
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
          onInteraction: async () => new Promise(() => undefined),
          ownerToken,
          rsUrl,
          state: null,
        });

        assert.ok(result.run_id, "timeout interaction run should expose run_id");

        const timeline = await runCli(["run", "timeline", requireRunId(result), "--as-url", asUrl, "--format", "json"]);
        assert.ok(timeline.json, "expected CLI --format json output to parse");

        const interactionCompleted = (timeline.json.data || []).find(
          (event) => event.event_type === "run.interaction_completed"
        );
        assert.ok(
          interactionCompleted,
          "run timeline should include run.interaction_completed for timed out interactions"
        );
        assert.equal(interactionCompleted.status, "timeout");
        assert.equal(interactionCompleted.data?.status, "timeout");
        assert.equal(interactionCompleted.data?.stream, "saved_tracks");
        assert.equal(timeline.stderr, "");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
      }
    });
  });

  test("run timeline keeps interaction cancelled artifacts inspectable", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-run-interaction-cancelled-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START') {
    process.stdout.write(JSON.stringify({
      type: 'INTERACTION',
      request_id: 'cli_run_interaction_cancelled',
      stream: 'saved_tracks',
      kind: 'credentials',
      message: 'Need a platform token',
      schema: {
        type: 'object',
        properties: {
          token: { type: 'string', format: 'password' },
        },
        required: ['token'],
      },
      timeout_seconds: 300,
    }) + '\\n');
    return;
  }
  if (msg.type === 'INTERACTION_RESPONSE') {
    process.stdout.write(JSON.stringify({ type: 'DONE', status: 'succeeded', records_emitted: 0 }) + '\\n');
    rl.close();
    process.exit(0);
  }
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
          onInteraction: () => Promise.reject(new Error("user aborted interaction")),
          ownerToken,
          rsUrl,
          state: null,
        });

        assert.ok(result.run_id, "cancelled interaction run should expose run_id");

        const timeline = await runCli(["run", "timeline", requireRunId(result), "--as-url", asUrl, "--format", "json"]);
        assert.ok(timeline.json, "expected CLI --format json output to parse");

        const interactionCompleted = (timeline.json.data || []).find(
          (event) => event.event_type === "run.interaction_completed"
        );
        assert.ok(
          interactionCompleted,
          "run timeline should include run.interaction_completed for cancelled interactions"
        );
        assert.equal(interactionCompleted.status, "cancelled");
        assert.equal(interactionCompleted.data?.status, "cancelled");
        assert.equal(interactionCompleted.data?.stream, "saved_tracks");
        assert.equal(timeline.stderr, "");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
      }
    });
  });

  test("run timeline keeps invalid interaction-handler response failures inspectable", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-run-interaction-invalid-response-"));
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
    type: 'INTERACTION',
    request_id: 'cli_run_interaction_invalid_response',
    stream: 'saved_tracks',
    kind: 'credentials',
    message: 'Need a platform token',
    schema: {
      type: 'object',
      properties: {
        token: { type: 'string', format: 'password' },
      },
      required: ['token'],
    },
    timeout_seconds: 300,
  }) + '\\n');
});
      `,
        "utf8"
      );

      try {
        let rejected: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          runConnector({
            admitRunConnection: fakeAdmitRunConnection(),
            collectionMode: "full_refresh",
            connectorId: spotifyManifest.connector_id,
            connectorPath,
            manifest: spotifyManifest as RuntimeConnectorManifest,
            onInteraction: async (message: unknown) => ({
              request_id: (message as { request_id?: string }).request_id,
              status: "success",
              type: "NOT_INTERACTION_RESPONSE",
            }),
            ownerToken,
            rsUrl,
            state: null,
          }),
          (err) => {
            rejected = asRuntimeError(err);
            assert.equal(rejected.failure_reason, "interaction_handler_invalid_response");
            assert.ok(rejected.run_id, "invalid interaction handler response should expose run_id");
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

        assert.equal(timeline.json.object, "run_timeline");
        assert.equal(timeline.json.run_id, requireRunId(rejected));

        const interactionRequired = (timeline.json.data || []).find(
          (event) => event.event_type === "run.interaction_required"
        );
        assert.ok(
          interactionRequired,
          "run timeline should include run.interaction_required before invalid handler responses fail the run"
        );
        assert.equal(interactionRequired.data?.stream, "saved_tracks");

        const interactionCompleted = (timeline.json.data || []).find(
          (event) => event.event_type === "run.interaction_completed"
        );
        assert.equal(
          interactionCompleted,
          undefined,
          "invalid handler responses should fail before run.interaction_completed is recorded"
        );

        const failedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "run timeline should include run.failed for invalid handler responses");
        assert.equal(failedEvent.data?.reason, "interaction_handler_invalid_response");
        assert.equal(failedEvent.data?.records_flushed, 0);
        assert.equal(failedEvent.data?.buffered_records_dropped, 0);
        assert.equal(failedEvent.data?.checkpoint_commit_status, "not_committed");
        assert.equal(timeline.stderr, "");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
      }
    });
  });

  test(
    "run timeline keeps malformed INTERACTION envelope failures inspectable without interaction artifacts",
    async () => {
      await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
        const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
        const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-run-interaction-invalid-envelope-"));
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
    type: 'INTERACTION',
    request_id: 'cli_run_interaction_invalid_envelope',
    kind: 'mystery',
    message: 'This should fail before entering the durable interaction timeline',
    schema: { type: 'object' },
    timeout_seconds: 300,
  }) + '\\n');
});
      `,
          "utf8"
        );

        try {
          let rejected: RuntimeRunConnectorError | undefined;
          await assert.rejects(
            runConnector({
              admitRunConnection: fakeAdmitRunConnection(),
              collectionMode: "full_refresh",
              connectorId: spotifyManifest.connector_id,
              connectorPath,
              manifest: spotifyManifest as RuntimeConnectorManifest,
              onInteraction: async () => ({
                data: {},
                request_id: "cli_run_interaction_invalid_envelope",
                status: "success",
                type: "INTERACTION_RESPONSE",
              }),
              ownerToken,
              rsUrl,
              state: null,
            }),
            (err) => {
              rejected = asRuntimeError(err);
              assert.equal(rejected.failure_reason, "connector_protocol_violation");
              assert.match(rejected.message, TOP_LEVEL_REGEX_84);
              assert.ok(rejected.run_id, "malformed interaction envelope should expose run_id");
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

          assert.equal(timeline.json.object, "run_timeline");
          assert.equal(timeline.json.run_id, requireRunId(rejected));
          assert.ok(!(timeline.json.data || []).some((event) => event.event_type === "run.interaction_required"));
          assert.ok(!(timeline.json.data || []).some((event) => event.event_type === "run.interaction_completed"));

          const failedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.failed");
          assert.ok(failedEvent, "run timeline should include run.failed for malformed interaction envelopes");
          assert.equal(failedEvent.data?.reason, "connector_protocol_violation");
          assert.equal(failedEvent.data?.records_flushed, 0);
          assert.equal(failedEvent.data?.buffered_records_dropped, 0);
          assert.equal(failedEvent.data?.checkpoint_commit_status, "not_committed");
          assert.equal(timeline.stderr, "");
        } finally {
          rmSync(tmpDir, { force: true, recursive: true });
        }
      });
    }
  );

  test(
    "run timeline keeps malformed INTERACTION schema failures inspectable without interaction artifacts",
    async () => {
      await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
        const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
        const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-run-interaction-invalid-schema-"));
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
    type: 'INTERACTION',
    request_id: 'cli_run_interaction_invalid_schema',
    kind: 'manual_action',
    message: 'This should fail before entering the durable interaction timeline',
    schema: ['not-an-object'],
    timeout_seconds: 300,
  }) + '\\n');
});
      `,
          "utf8"
        );

        try {
          let rejected: RuntimeRunConnectorError | undefined;
          await assert.rejects(
            runConnector({
              admitRunConnection: fakeAdmitRunConnection(),
              collectionMode: "full_refresh",
              connectorId: spotifyManifest.connector_id,
              connectorPath,
              manifest: spotifyManifest as RuntimeConnectorManifest,
              onInteraction: async () => ({
                data: {},
                request_id: "cli_run_interaction_invalid_schema",
                status: "success",
                type: "INTERACTION_RESPONSE",
              }),
              ownerToken,
              rsUrl,
              state: null,
            }),
            (err) => {
              rejected = asRuntimeError(err);
              assert.equal(rejected.failure_reason, "connector_protocol_violation");
              assert.match(rejected.message, TOP_LEVEL_REGEX_85);
              assert.ok(rejected.run_id, "malformed INTERACTION schema should expose run_id");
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

          assert.equal(timeline.json.object, "run_timeline");
          assert.equal(timeline.json.run_id, requireRunId(rejected));
          assert.ok(!(timeline.json.data || []).some((event) => event.event_type === "run.interaction_required"));
          assert.ok(!(timeline.json.data || []).some((event) => event.event_type === "run.interaction_completed"));

          const failedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.failed");
          assert.ok(failedEvent, "run timeline should include run.failed for malformed INTERACTION schema values");
          assert.equal(failedEvent.data?.reason, "connector_protocol_violation");
          assert.equal(failedEvent.data?.records_flushed, 0);
          assert.equal(failedEvent.data?.buffered_records_dropped, 0);
          assert.equal(failedEvent.data?.checkpoint_commit_status, "not_committed");
          assert.equal(timeline.stderr, "");
        } finally {
          rmSync(tmpDir, { force: true, recursive: true });
        }
      });
    }
  );

  test(
    "run timeline keeps malformed PROGRESS envelope failures inspectable without progress artifacts",
    async () => {
      await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
        const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
        const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-run-progress-invalid-envelope-"));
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
    type: 'PROGRESS',
    stream: 'top_artists',
    message: 42,
  }) + '\\n');
});
      `,
          "utf8"
        );

        try {
          let rejected: RuntimeRunConnectorError | undefined;
          await assert.rejects(
            runConnector({
              admitRunConnection: fakeAdmitRunConnection(),
              collectionMode: "full_refresh",
              connectorId: spotifyManifest.connector_id,
              connectorPath,
              manifest: spotifyManifest as RuntimeConnectorManifest,
              ownerToken,
              rsUrl,
              state: null,
            }),
            (err) => {
              rejected = asRuntimeError(err);
              assert.equal(rejected.failure_reason, "connector_protocol_violation");
              assert.ok(rejected.run_id, "malformed PROGRESS envelope should expose run_id");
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

          assert.equal(timeline.json.object, "run_timeline");
          assert.equal(timeline.json.run_id, requireRunId(rejected));
          assert.ok(!(timeline.json.data || []).some((event) => event.event_type === "run.progress_reported"));

          const failedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.failed");
          assert.ok(failedEvent, "run timeline should include run.failed for malformed PROGRESS envelopes");
          assert.equal(failedEvent.data?.reason, "connector_protocol_violation");
          assert.equal(failedEvent.data?.records_flushed, 0);
          assert.equal(failedEvent.data?.buffered_records_dropped, 0);
          assert.equal(failedEvent.data?.checkpoint_commit_status, "not_committed");
          assert.equal(timeline.stderr, "");
        } finally {
          rmSync(tmpDir, { force: true, recursive: true });
        }
      });
    }
  );

  test(
    "run timeline keeps malformed PROGRESS total failures inspectable without progress artifacts",
    async () => {
      await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
        const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
        const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-run-progress-invalid-total-"));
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
    type: 'PROGRESS',
    stream: 'top_artists',
    message: 'still malformed',
    count: 1,
    total: -3,
  }) + '\\n');
});
      `,
          "utf8"
        );

        try {
          let rejected: RuntimeRunConnectorError | undefined;
          await assert.rejects(
            runConnector({
              admitRunConnection: fakeAdmitRunConnection(),
              collectionMode: "full_refresh",
              connectorId: spotifyManifest.connector_id,
              connectorPath,
              manifest: spotifyManifest as RuntimeConnectorManifest,
              ownerToken,
              rsUrl,
              state: null,
            }),
            (err) => {
              rejected = asRuntimeError(err);
              assert.equal(rejected.failure_reason, "connector_protocol_violation");
              assert.match(rejected.message, TOP_LEVEL_REGEX_86);
              assert.ok(rejected.run_id, "malformed PROGRESS total should expose run_id");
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

          assert.equal(timeline.json.object, "run_timeline");
          assert.equal(timeline.json.run_id, requireRunId(rejected));
          assert.ok(!(timeline.json.data || []).some((event) => event.event_type === "run.progress_reported"));

          const failedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.failed");
          assert.ok(failedEvent, "run timeline should include run.failed for malformed PROGRESS totals");
          assert.equal(failedEvent.data?.reason, "connector_protocol_violation");
          assert.equal(failedEvent.data?.records_flushed, 0);
          assert.equal(failedEvent.data?.buffered_records_dropped, 0);
          assert.equal(failedEvent.data?.checkpoint_commit_status, "not_committed");
          assert.equal(timeline.stderr, "");
        } finally {
          rmSync(tmpDir, { force: true, recursive: true });
        }
      });
    }
  );

  test(
    "run timeline keeps undeclared-stream PROGRESS failures inspectable without progress artifacts",
    async () => {
      await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
        const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
        const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-run-progress-undeclared-stream-"));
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
    type: 'PROGRESS',
    stream: 'ghost_stream',
    message: 'wrong stream should fail',
  }) + '\\n');
});
      `,
          "utf8"
        );

        try {
          let rejected: RuntimeRunConnectorError | undefined;
          await assert.rejects(
            runConnector({
              admitRunConnection: fakeAdmitRunConnection(),
              collectionMode: "full_refresh",
              connectorId: spotifyManifest.connector_id,
              connectorPath,
              manifest: spotifyManifest as RuntimeConnectorManifest,
              ownerToken,
              rsUrl,
              state: null,
            }),
            (err) => {
              rejected = asRuntimeError(err);
              assert.equal(rejected.failure_reason, "connector_protocol_violation");
              assert.match(rejected.message, TOP_LEVEL_REGEX_87);
              assert.ok(rejected.run_id, "undeclared-stream PROGRESS failure should expose run_id");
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

          assert.equal(timeline.json.object, "run_timeline");
          assert.equal(timeline.json.run_id, requireRunId(rejected));
          assert.ok(!(timeline.json.data || []).some((event) => event.event_type === "run.progress_reported"));

          const failedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.failed");
          assert.ok(failedEvent, "run timeline should include run.failed for undeclared-stream PROGRESS envelopes");
          assert.equal(failedEvent.data?.reason, "connector_protocol_violation");
          assert.equal(failedEvent.data?.records_flushed, 0);
          assert.equal(failedEvent.data?.buffered_records_dropped, 0);
          assert.equal(failedEvent.data?.checkpoint_commit_status, "not_committed");
          assert.equal(timeline.stderr, "");
        } finally {
          rmSync(tmpDir, { force: true, recursive: true });
        }
      });
    }
  );

  test(
    "run timeline keeps malformed SKIP_RESULT envelope failures inspectable without skip artifacts",
    async () => {
      await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
        const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
        const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-run-skip-invalid-envelope-"));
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
    type: 'SKIP_RESULT',
    stream: 'saved_tracks',
    reason: '',
    message: 'missing reason content should fail',
  }) + '\\n');
});
      `,
          "utf8"
        );

        try {
          let rejected: RuntimeRunConnectorError | undefined;
          await assert.rejects(
            runConnector({
              admitRunConnection: fakeAdmitRunConnection(),
              collectionMode: "full_refresh",
              connectorId: spotifyManifest.connector_id,
              connectorPath,
              manifest: spotifyManifest as RuntimeConnectorManifest,
              ownerToken,
              rsUrl,
              state: null,
            }),
            (err) => {
              rejected = asRuntimeError(err);
              assert.equal(rejected.failure_reason, "connector_protocol_violation");
              assert.ok(rejected.run_id, "malformed SKIP_RESULT envelope should expose run_id");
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

          assert.equal(timeline.json.object, "run_timeline");
          assert.equal(timeline.json.run_id, requireRunId(rejected));
          assert.ok(!(timeline.json.data || []).some((event) => event.event_type === "run.stream_skipped"));

          const failedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.failed");
          assert.ok(failedEvent, "run timeline should include run.failed for malformed SKIP_RESULT envelopes");
          assert.equal(failedEvent.data?.reason, "connector_protocol_violation");
          assert.equal(failedEvent.data?.records_flushed, 0);
          assert.equal(failedEvent.data?.buffered_records_dropped, 0);
          assert.equal(failedEvent.data?.checkpoint_commit_status, "not_committed");
          assert.equal(timeline.stderr, "");
        } finally {
          rmSync(tmpDir, { force: true, recursive: true });
        }
      });
    }
  );

  test(
    "run timeline keeps undeclared-stream SKIP_RESULT failures inspectable without skip artifacts",
    async () => {
      await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
        const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
        const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-run-skip-undeclared-stream-"));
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
    type: 'SKIP_RESULT',
    stream: 'ghost_stream',
    reason: 'rate_limited',
    message: 'wrong stream should fail',
  }) + '\\n');
});
      `,
          "utf8"
        );

        try {
          let rejected: RuntimeRunConnectorError | undefined;
          await assert.rejects(
            runConnector({
              admitRunConnection: fakeAdmitRunConnection(),
              collectionMode: "full_refresh",
              connectorId: spotifyManifest.connector_id,
              connectorPath,
              manifest: spotifyManifest as RuntimeConnectorManifest,
              ownerToken,
              rsUrl,
              state: null,
            }),
            (err) => {
              rejected = asRuntimeError(err);
              assert.equal(rejected.failure_reason, "connector_protocol_violation");
              assert.match(rejected.message, TOP_LEVEL_REGEX_88);
              assert.ok(rejected.run_id, "undeclared-stream SKIP_RESULT failure should expose run_id");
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

          assert.equal(timeline.json.object, "run_timeline");
          assert.equal(timeline.json.run_id, requireRunId(rejected));
          assert.ok(!(timeline.json.data || []).some((event) => event.event_type === "run.stream_skipped"));

          const failedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.failed");
          assert.ok(failedEvent, "run timeline should include run.failed for undeclared-stream SKIP_RESULT envelopes");
          assert.equal(failedEvent.data?.reason, "connector_protocol_violation");
          assert.equal(failedEvent.data?.records_flushed, 0);
          assert.equal(failedEvent.data?.buffered_records_dropped, 0);
          assert.equal(failedEvent.data?.checkpoint_commit_status, "not_committed");
          assert.equal(timeline.stderr, "");
        } finally {
          rmSync(tmpDir, { force: true, recursive: true });
        }
      });
    }
  );

  test(
    "run timeline keeps pending-interaction protocol violations inspectable without fabricating blocked artifacts",
    async (subT) => {
      const scenarios = [
        {
          emitted: `process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'saved_tracks',
    record: {
      key: 'blocked_record',
      data: { id: 'blocked_record', name: 'Blocked Record' },
      emitted_at: '2026-04-18T00:00:00Z',
    },
  }) + '\\n');`,
          expectedMessage: "Connector emitted RECORD while waiting for INTERACTION_RESPONSE",
          name: "RECORD while waiting for INTERACTION_RESPONSE",
        },
        {
          emitted: `process.stdout.write(JSON.stringify({
    type: 'STATE',
    stream: 'saved_tracks',
    value: { cursor: 'blocked_cursor' },
  }) + '\\n');`,
          expectedMessage: "Connector emitted STATE while waiting for INTERACTION_RESPONSE",
          name: "STATE while waiting for INTERACTION_RESPONSE",
        },
        {
          emitted: `process.stdout.write(JSON.stringify({
    type: 'PROGRESS',
    stream: 'saved_tracks',
    message: 'blocked progress',
  }) + '\\n');`,
          expectedMessage: "Connector emitted PROGRESS while waiting for INTERACTION_RESPONSE",
          name: "PROGRESS while waiting for INTERACTION_RESPONSE",
        },
        {
          emitted: `process.stdout.write(JSON.stringify({
    type: 'SKIP_RESULT',
    stream: 'saved_tracks',
    reason: 'rate_limited',
    message: 'blocked skip',
  }) + '\\n');`,
          expectedMessage: "Connector emitted SKIP_RESULT while waiting for INTERACTION_RESPONSE",
          name: "SKIP_RESULT while waiting for INTERACTION_RESPONSE",
        },
        {
          emitted: `process.stdout.write(JSON.stringify({
    type: 'INTERACTION',
    request_id: 'cli_run_interaction_pending_second',
    stream: 'saved_tracks',
    kind: 'credentials',
    message: 'second interaction should fail',
    schema: { type: 'object', properties: { token: { type: 'string' } } },
    timeout_seconds: 300,
  }) + '\\n');`,
          expectedMessage: "Connector emitted INTERACTION while waiting for INTERACTION_RESPONSE",
          name: "INTERACTION while waiting for INTERACTION_RESPONSE",
        },
        {
          emitted: `process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'succeeded',
    records_emitted: 0,
  }) + '\\n');`,
          expectedMessage: "Connector emitted DONE while waiting for INTERACTION_RESPONSE",
          name: "DONE while waiting for INTERACTION_RESPONSE",
        },
        {
          emitted: `process.stdout.write('{this-is-not-json}\\n');`,
          expectedMessage: TOP_LEVEL_REGEX_89,
          name: "invalid JSONL while waiting for INTERACTION_RESPONSE",
        },
      ];

      for await (const scenario of scenarios) {
        await subT.test(scenario.name, async () => {
          await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
            const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
            const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-run-pending-interaction-"));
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
    type: 'INTERACTION',
    request_id: 'cli_run_interaction_pending',
    stream: 'saved_tracks',
    kind: 'credentials',
    message: 'Need a platform token',
    schema: {
      type: 'object',
      properties: {
        token: { type: 'string', format: 'password' },
      },
      required: ['token'],
    },
    timeout_seconds: 300,
  }) + '\\n');
  ${scenario.emitted}
});
          `,
              "utf8"
            );

            try {
              let rejected: RuntimeRunConnectorError | undefined;
              await assert.rejects(
                runConnector({
                  admitRunConnection: fakeAdmitRunConnection(),
                  collectionMode: "full_refresh",
                  connectorId: spotifyManifest.connector_id,
                  connectorPath,
                  manifest: spotifyManifest as RuntimeConnectorManifest,
                  onInteraction: async () => new Promise(() => undefined),
                  ownerToken,
                  rsUrl,
                  state: null,
                }),
                (err) => {
                  rejected = asRuntimeError(err);
                  assert.equal(rejected.failure_reason, "connector_protocol_violation");
                  if (scenario.expectedMessage instanceof RegExp) {
                    assert.match(rejected.message, scenario.expectedMessage);
                  } else {
                    assert.equal(rejected.message, scenario.expectedMessage);
                  }
                  assert.ok(rejected.run_id, `${scenario.name} should expose run_id`);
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

              assert.equal(timeline.json.object, "run_timeline");
              assert.equal(timeline.json.run_id, requireRunId(rejected));

              const interactionRequiredEvents = (timeline.json.data || []).filter(
                (event) => event.event_type === "run.interaction_required"
              );
              assert.equal(
                interactionRequiredEvents.length,
                1,
                "pending-interaction violations should preserve the first interaction request only"
              );
              assert.ok(!(timeline.json.data || []).some((event) => event.event_type === "run.interaction_completed"));
              assert.ok(!(timeline.json.data || []).some((event) => event.event_type === "run.progress_reported"));
              assert.ok(!(timeline.json.data || []).some((event) => event.event_type === "run.stream_skipped"));
              assert.ok(!(timeline.json.data || []).some((event) => event.event_type === "run.state_staged"));
              assert.ok(!(timeline.json.data || []).some((event) => event.event_type === "run.state_advanced"));
              assert.ok(!(timeline.json.data || []).some((event) => event.event_type === "run.completed"));

              const failedEvent = (timeline.json.data || []).find((event) => event.event_type === "run.failed");
              assert.ok(
                failedEvent,
                "run timeline should include run.failed for pending-interaction protocol violations"
              );
              assert.equal(failedEvent.data?.reason, "connector_protocol_violation");
              assert.equal(failedEvent.data?.records_flushed, 0);
              assert.equal(failedEvent.data?.buffered_records_dropped, 0);
              assert.equal(failedEvent.data?.checkpoint_commit_status, "not_committed");
              assert.equal(timeline.stderr, "");
            } finally {
              rmSync(tmpDir, { force: true, recursive: true });
            }
          });
        });
      }
    }
  );
});
