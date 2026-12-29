// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";
import { runCollectorConnector } from "./collector-runner.ts";
import type { TerminalCoverageFact, TerminalRunCommitRequest } from "./local-device-client.ts";
import { canonicalTerminalRunCommitEnvelope, hashCanonicalJson } from "./local-device-envelope.ts";

/**
 * From the beginning it reads two records; from a saved place only a later one. It reports that it collected its store.
 */
const CONNECTOR_SCRIPT = `
process.stdin.once("data", (line) => {
  const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
  const keys = JSON.parse(String(line).split("\\n")[0]).state ? ["later"] : ["refused", "stored"];
  for (const key of keys) {
    send({ type: "RECORD", stream: "messages", key, data: { text: key }, emitted_at: "2026-01-01T00:00:00.000Z" });
  }
  send({ type: "STATE", stream: "messages", cursor: "end" });
  send({
    type: "DONE", status: "succeeded", records_emitted: keys.length,
    coverage: { version: 1, collection_scope: "unscoped", streams: [
      { stream: "messages", scoped: true, stores: [{ store: "messages", status: "collected" }] },
    ] },
  });
});
`;

/** A collector with a queue of its own, against a server that refuses the record "refused" while `refuses` is set. */
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "collector-refused-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const connectorPath = join(root, "connector.mjs");
  await writeFile(connectorPath, CONNECTOR_SCRIPT);

  const stored: string[] = [];
  const refused: string[] = [];
  const commits: TerminalRunCommitRequest[] = [];
  let runSequence = 0;
  const server = { refuses: true, state: {} as Record<string, unknown> };
  const answer = (value: unknown) => Promise.resolve(Response.json(value));
  t.mock.method(globalThis, "fetch", (url: URL, init: RequestInit) => {
    const body = JSON.parse(String(init.body ?? "{}"));
    if (url.pathname.endsWith("/heartbeat")) {
      return answer({ status: "accepted" });
    }
    if (url.pathname.endsWith("/state")) {
      return answer({ connector_instance_id: "fixture-connection", state: server.state });
    }
    if (url.pathname.endsWith("/run-starts")) {
      runSequence += 1;
      return answer({
        object: "device_run_start",
        run_id: body.run_id,
        run_sequence: runSequence,
        storage_epoch: 1,
      });
    }
    if (url.pathname.endsWith("/ingest-batches")) {
      const keys = (body.records as { record_key: string }[]).map((record) => record.record_key);
      const rejected = keys.filter((key) => server.refuses && key === "refused");
      refused.push(...rejected);
      stored.push(...keys.filter((key) => !rejected.includes(key)));
      return answer({
        accepted_record_count: keys.length - rejected.length,
        object: "device_ingest_batch_result",
        rejected_record_count: rejected.length,
        status: "accepted",
      });
    }
    if (url.pathname.endsWith("/terminal-run-commits")) {
      commits.push(body);
      return answer({
        commit_id: body.commit_id,
        envelope_hash: hashCanonicalJson(canonicalTerminalRunCommitEnvelope(body)),
        object: "device_terminal_run_commit",
        run_id: body.run_id,
        terminal_event_id: "fixture-event",
      });
    }
    if (url.pathname.includes("/local-collector-gaps")) {
      return answer({ object: "device_local_collector_gap", reason: body.reason, status: "pending" });
    }
    throw new Error(`unexpected fixture request: ${url.pathname}`);
  });

  const run = (maxEnqueuedBatchesPerRun = 1) =>
    runCollectorConnector({
      baseUrl: "https://collector.invalid",
      batchSize: 1,
      connector: {
        args: [connectorPath],
        artifactDigest: `sha256:${"b".repeat(64)}`,
        collectionProfileVersion: "0.1.0",
        command: process.execPath,
        connector_id: "fixture-refused",
        coverageStoreStreams: ["messages"],
        declaresCoverageStores: true,
        manifestFingerprint: "a".repeat(64),
        protocol_capabilities: ["RUN_COVERAGE_V1"],
        runCoverageVersion: 1,
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "fixture",
      deviceToken: "fixture",
      executionRoot: root,
      outboxPolicy: { maxEnqueuedBatchesPerRun },
      queuePath: join(root, "outbox.sqlite"),
      sourceInstanceId: "fixture-source",
    });

  const facts = (commit: number) => commits[commit]?.terminal_facts?.[0] as TerminalCoverageFact | undefined;
  return { commits, facts, refused, run, server, stored };
}

test("a record the server refused in an earlier run of the import is not reported as collected", async (t) => {
  const { commits, facts, refused, run, server, stored } = await fixture(t);

  const first = await run();
  assert.equal(first.scanBudgetExceeded, true, "the import needs a second run");
  const second = await run();
  assert.equal(second.done?.status, "succeeded");
  assert.deepEqual(refused, ["refused"]);
  assert.deepEqual(stored, ["stored"], "the server never stored the refused record");

  assert.equal(commits.length, 1);
  const fact = facts(0);
  assert.ok(fact);
  assert.equal(fact.runtime_accounting.detail_complete, false, "one record of this import is missing");
  assert.ok(fact.runtime_accounting.outstanding_debt > 0);
  assert.notEqual(fact.stores[0]?.status, "collected");

  // The next import starts at zero: it sends both records again, and the server now takes them.
  server.refuses = false;
  assert.equal((await run()).scanBudgetExceeded, true);
  await run();
  const next = facts(1);
  assert.equal(next?.runtime_accounting.outstanding_debt, 0);
  assert.equal(next?.stores[0]?.status, "collected");
});

test("a refused record stays reported as missing after the place is saved, until a read from the beginning", async (t) => {
  const { commits, facts, run, server, stored } = await fixture(t);
  await run(10);
  assert.ok((facts(0)?.runtime_accounting.outstanding_debt ?? 0) > 0);

  // The place is saved, so the next runs read only what is new and never offer the refused record again.
  server.state = { messages: "end" };
  server.refuses = false;
  await run(10);
  await run(10);
  assert.equal(commits.length, 3);
  for (const commit of [1, 2]) {
    assert.equal(facts(commit)?.runtime_accounting.outstanding_debt, 1, "it is still missing");
    assert.notEqual(facts(commit)?.stores[0]?.status, "collected");
  }
  assert.deepEqual(stored, ["stored", "later", "later"]);

  // Read from the beginning: every record is offered again, and the server takes them all.
  server.state = {};
  await run(10);
  assert.equal(facts(3)?.runtime_accounting.outstanding_debt, 0);
  assert.equal(facts(3)?.stores[0]?.status, "collected");
});
