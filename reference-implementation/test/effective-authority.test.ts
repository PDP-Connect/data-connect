// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { listSpineEventsPage } from "../lib/spine.ts";
import type { RuntimeRunConnectorOptions } from "../runtime/index.ts";
import { runConnector } from "./helpers/run-bundled-connector.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { makeTemporaryDbPath, makeTemporaryDir } from "./helpers/temp-dir.ts";

// Collection Profile 3.3.9: "A runtime MUST emit the record before the
// connector's first possible egress", and the record "states what the runtime
// actually resolved, not what the manifest asked for".

const CONNECTOR_ID = "https://registry.pdpp.dev/connectors/test-effective-authority";
const CONNECTION_ID = "cin_test_effective_authority";
const AUTHORITY_WRITE_REFUSED_RE = /authority write refused/;
const AUTHORITY_NOT_PERSISTED_RE = /cannot persist the effective authority record/;
const AUTHORITY_ROWS_SQL =
  "SELECT COUNT(*) AS n FROM spine_events WHERE run_id = ? AND event_type = 'run.effective_authority'";

function admitAnyConnection(input: { connectorId: string; connectorInstanceId: string | null }) {
  return Promise.resolve({
    connectorId: input.connectorId,
    connectorInstanceId: input.connectorInstanceId ?? CONNECTION_ID,
    ownerSubjectId: "owner_local",
  });
}

/**
 * A connector whose first act, before START and before any stdin read, is to
 * count the authority rows already durable in the database file, from its own
 * connection. That is the earliest moment a real connector could egress.
 */
function launchFixture(dbPath: string, runId: string): { markerPath: string; options: RuntimeRunConnectorOptions } {
  const dir = makeTemporaryDir("pdpp-effective-authority-");
  const connectorPath = join(dir, "stub.mjs");
  const markerPath = join(dir, "first-act");
  writeFileSync(
    connectorPath,
    `import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
let seen;
try {
  seen = String(new DatabaseSync(${JSON.stringify(dbPath)}, { readOnly: true }).prepare(${JSON.stringify(AUTHORITY_ROWS_SQL)}).get(${JSON.stringify(runId)}).n);
} catch (error) {
  seen = "error: " + error.message;
}
writeFileSync(${JSON.stringify(markerPath)}, seen);
setTimeout(() => process.exit(7), 250);
`,
    "utf8"
  );
  return {
    markerPath,
    options: {
      admitRunConnection: admitAnyConnection,
      connectorConfigStore: { getActiveRevision: () => Promise.resolve(null) },
      connectorId: CONNECTOR_ID,
      connectorInstanceId: CONNECTION_ID,
      connectorPath,
      detailGapStore: { listPendingGaps: () => Promise.resolve([]) },
      manifest: {
        runtime_requirements: { bindings: { desktop_session: { required: false }, network: { required: true } } },
        streams: [{ name: "noop", primary_key: "id" }],
      },
      onProgress: () => undefined,
      ownerToken: "",
      rsUrl: "http://127.0.0.1:1",
      runId,
    },
  };
}

test("a run's authority record is durable before the connector's first act and states only what was resolved", {
  timeout: 15_000,
}, async () => {
  const dbPath = makeTemporaryDbPath("pdpp-effective-authority-db-");
  initDb(dbPath);
  await createPeopleStore().adoptInstallOwner("owner_local");
  try {
    const runId = "run_effective_authority_recorded";
    const { markerPath, options } = launchFixture(dbPath, runId);
    await runConnector(options).catch(() => undefined);

    assert.equal(readFileSync(markerPath, "utf8"), "1", "the record was already durable when the connector first ran");
    const { events } = listSpineEventsPage("run", runId, { limit: 20, subjectId: "owner_local" });
    const recorded = events.find((event) => event.event_type === "run.effective_authority");
    assert.ok(recorded, "a run.effective_authority event exists");
    const { effective_authority: record } = recorded.data as { effective_authority: { recorded_at: string } };
    assert.deepEqual(record, {
      connector_id: "test-effective-authority",
      connector_instance_id: CONNECTION_ID,
      instances: {
        desktop_session: {
          interface: null,
          kind: "desktop_session",
          lifecycle: "optional_not_granted",
          reason: "kind desktop_session is not implemented by this runtime",
          required: false,
        },
        network: { coverage: "not_observable", interface: null, kind: "network", lifecycle: "granted", required: true },
      },
      mechanism: { name: "node-child-process", version: process.versions.node },
      policy_exceptions: [],
      recorded_at: record.recorded_at,
      remaining_ambient_access: ["host_network", "host_filesystem", "child_processes"],
      run_id: runId,
      schema_version: 1,
    });
  } finally {
    closeDb();
  }
});

test("placement is refused, and the connector never runs, when the authority record cannot be written", {
  timeout: 15_000,
}, async () => {
  const dbPath = makeTemporaryDbPath("pdpp-effective-authority-db-");
  initDb(dbPath);
  try {
    // Only the authority record's insert fails; every other write still works.
    getDb().exec(
      `CREATE TRIGGER refuse_authority BEFORE INSERT ON spine_events WHEN NEW.event_type = 'run.effective_authority'
       BEGIN SELECT RAISE(ABORT, 'authority write refused'); END`
    );
    const { markerPath, options } = launchFixture(dbPath, "run_effective_authority_unwritable");
    await assert.rejects(runConnector(options), AUTHORITY_WRITE_REFUSED_RE);
    assert.equal(existsSync(markerPath), false, "the connector was not spawned");
  } finally {
    closeDb();
  }
});

test("placement is refused, and the connector never runs, when the writer reports nothing persisted", {
  timeout: 15_000,
}, async () => {
  const dbPath = makeTemporaryDbPath("pdpp-effective-authority-db-");
  initDb(dbPath);
  const { markerPath, options } = launchFixture(dbPath, "run_effective_authority_not_persisted");
  // With no open database the spine writer returns null instead of throwing.
  closeDb();
  await assert.rejects(runConnector(options), AUTHORITY_NOT_PERSISTED_RE);
  assert.equal(existsSync(markerPath), false, "the connector was not spawned");
});
