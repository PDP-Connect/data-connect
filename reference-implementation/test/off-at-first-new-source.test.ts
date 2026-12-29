// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A new source starts with the streams its connector marks as off at first left out, in its own settings. A source that
 * exists never changes because of the mark, and the owner's choice always wins.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { leaveAddedStreamsOff } from "../server/connector-install/manifest-registration.ts";
import { resolveRunSettings } from "../server/connector-run-config.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { getDefaultConnectorInstanceConfigStore } from "../server/stores/connector-instance-config-store.ts";
import {
  createPostgresConnectorInstanceStore,
  createSqliteConnectorInstanceStore,
} from "../server/stores/connector-instance-store.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const NOW = "2026-12-27T12:00:00.000Z";
const OWNER = "owner-1";
const CONNECTOR = "example-tool";
const manifest = (mark: Record<string, unknown>) =>
  JSON.stringify({
    connector_id: CONNECTOR,
    streams: [{ name: "messages" }, { name: "sessions" }, { name: "tool_calls", required: true, ...mark }],
  });

interface Backend {
  readonly addSource: (id: string, changes?: { displayName?: string; status?: string }) => Promise<unknown>;
  readonly register: (declared: string) => Promise<unknown>;
  /** Spoils the stored settings of a source, so that they are no settings any more. */
  readonly unreadable: (id: string) => Promise<unknown>;
}

const sourceRecord = (id: string, changes: { displayName?: string; status?: string } = {}) => ({
  connectorId: CONNECTOR,
  connectorInstanceId: id,
  createdAt: NOW,
  displayName: id,
  ownerSubjectId: OWNER,
  sourceBinding: { kind: "account" },
  sourceBindingKey: `binding-${id}`,
  sourceKind: "account",
  status: "active",
  updatedAt: NOW,
  ...changes,
});

const leftOut = async (id: string) => [...(await resolveRunSettings({ connectorInstanceId: id })).leftOut];

async function scenario({ addSource, register, unreadable }: Backend): Promise<void> {
  const settings = getDefaultConnectorInstanceConfigStore();

  await register(manifest({}));
  await addSource("before");
  assert.equal(await settings.getActiveRevision("before"), null, "no mark, no settings");

  // The connector is updated and now marks one of its streams.
  await register(manifest({ selected_by_default: false }));
  await addSource("before", { displayName: "renamed" });
  assert.deepEqual(await leftOut("before"), [], "a source that exists keeps everything it kept");

  await addSource("new", { status: "draft" });
  assert.deepEqual(await leftOut("new"), ["tool_calls"], "a source starts that way while it is still being set up");
  const start = await settings.getActiveRevision("new");
  assert.equal(start?.origin, "default");
  assert.equal(start?.isExplicit, false);
  assert.equal(start?.confirmedBy, null, "nobody is said to have chosen it");
  assert.equal((await resolveRunSettings({ connectorInstanceId: "new" })).connectorOptions, null, "no connector option is set");

  // The owner turns it on. Finishing the set-up and later changes of the source leave that alone.
  const pointer = await settings.getCurrentPointer("new");
  const choice = await settings.propose({
    baseEpoch: pointer?.storageEpoch ?? 0,
    baseRevision: pointer?.activeRevision ?? 0,
    config: { $streams: { messages: true, sessions: true, tool_calls: true } },
    connectorInstanceId: "new",
    provenance: { isExplicit: true, origin: "owner", setAt: NOW, setBy: "owner", sourceOfChange: "test" },
  });
  await settings.confirm({ authenticatedOwnerSubjectId: OWNER, confirmedAt: NOW, connectorInstanceId: "new", revision: choice.revision });
  await addSource("new", { displayName: "ready", status: "active" });
  assert.deepEqual(await leftOut("new"), [], "the owner's choice stays");

  // The connector takes the mark back: a source that started without the stream still leaves it out.
  await addSource("second");
  await register(manifest({}));
  await addSource("second", { displayName: "later" });
  assert.deepEqual(await leftOut("second"), ["tool_calls"], "only the owner changes a source that exists");

  // An update that ADDS a stream marked off leaves it off for the sources that exist, beside what each already chose.
  const withAdded = JSON.parse(manifest({})) as { streams: Record<string, unknown>[] };
  withAdded.streams.push({ name: "raw_output", selected_by_default: false });
  await leaveAddedStreamsOff(CONNECTOR, JSON.parse(manifest({})), withAdded);
  assert.deepEqual(await leftOut("before"), ["raw_output"]);
  assert.deepEqual(await leftOut("new"), ["raw_output"], "the owner's earlier choice stays");
  assert.deepEqual((await leftOut("second")).sort(), ["raw_output", "tool_calls"]);
  const written = await settings.getActiveRevision("before");
  assert.deepEqual([written?.origin, written?.isExplicit, written?.confirmedBy], ["default", false, null]);

  // A proposal made after a rollback cannot name the stream that the update added.
  await register(JSON.stringify(withAdded));
  await register(manifest({}));
  const rollbackBase = await settings.getCurrentPointer("second");
  assert.ok(rollbackBase);
  await settings.propose({
    baseEpoch: rollbackBase.storageEpoch,
    baseRevision: rollbackBase.activeRevision,
    config: { $streams: { sessions: false, tool_calls: false } },
    connectorInstanceId: "second",
    provenance: { isExplicit: true, origin: "agent", setAt: NOW, setBy: "agent", sourceOfChange: "test" },
  });
  await leaveAddedStreamsOff(CONNECTOR, JSON.parse(manifest({})), withAdded);
  await register(JSON.stringify(withAdded));
  assert.deepEqual(await settings.getCurrentPointer("second"), rollbackBase, "the active settings already keep the stream off");
  const afterRollback = (await settings.listRevisions("second")).filter((revision) => revision.status === "proposed");
  assert.equal(afterRollback.length, 1);
  await settings.confirm({ authenticatedOwnerSubjectId: OWNER, confirmedAt: NOW, connectorInstanceId: "second", revision: afterRollback[0]!.revision });
  assert.deepEqual((await leftOut("second")).sort(), ["raw_output", "sessions", "tool_calls"]);

  // A kind the owner already turned on keeps that choice when a proposal comes from a rolled-back version.
  const onBase = await settings.getCurrentPointer("new");
  assert.ok(onBase);
  const turnOn = await settings.propose({
    baseEpoch: onBase.storageEpoch,
    baseRevision: onBase.activeRevision,
    config: { $streams: { raw_output: true } },
    connectorInstanceId: "new",
    provenance: { isExplicit: true, origin: "owner", setAt: NOW, setBy: "owner", sourceOfChange: "test" },
  });
  await settings.confirm({ authenticatedOwnerSubjectId: OWNER, confirmedAt: NOW, connectorInstanceId: "new", revision: turnOn.revision });
  await register(manifest({}));
  const onRollback = await settings.getCurrentPointer("new");
  assert.ok(onRollback);
  await settings.propose({
    baseEpoch: onRollback.storageEpoch,
    baseRevision: onRollback.activeRevision,
    config: { $streams: { sessions: false } },
    connectorInstanceId: "new",
    provenance: { isExplicit: true, origin: "agent", setAt: NOW, setBy: "agent", sourceOfChange: "test" },
  });
  await leaveAddedStreamsOff(CONNECTOR, JSON.parse(manifest({})), withAdded);
  await register(JSON.stringify(withAdded));
  const onProposal = (await settings.listRevisions("new")).find((revision) => revision.status === "proposed");
  assert.ok(onProposal);
  await settings.confirm({ authenticatedOwnerSubjectId: OWNER, confirmedAt: NOW, connectorInstanceId: "new", revision: onProposal.revision });
  assert.deepEqual(await leftOut("new"), ["sessions"], "raw_output stays on");

  // A proposal that waits for the owner still waits after the write, and confirming it keeps the new stream off.
  const base = await settings.getCurrentPointer("before");
  await settings.propose({
    baseEpoch: base?.storageEpoch ?? 0,
    baseRevision: base?.activeRevision ?? 0,
    config: { $streams: { sessions: false } },
    connectorInstanceId: "before",
    provenance: { isExplicit: true, origin: "agent", setAt: NOW, setBy: "agent", sourceOfChange: "test" },
  });
  const further = structuredClone(withAdded);
  further.streams.push({ name: "debug_output", selected_by_default: false });
  await leaveAddedStreamsOff(CONNECTOR, withAdded, further);
  const waiting = (await settings.listRevisions("before")).filter((revision) => revision.status === "proposed");
  assert.equal(waiting.length, 1);
  await settings.confirm({ authenticatedOwnerSubjectId: OWNER, confirmedAt: NOW, connectorInstanceId: "before", revision: waiting[0]?.revision ?? 0 });
  assert.deepEqual((await leftOut("before")).sort(), ["debug_output", "sessions"]);

  // Settings of one source that cannot be read are left alone; the other sources are still written.
  await unreadable("new");
  const another = structuredClone(further);
  another.streams.push({ name: "trace_output", selected_by_default: false });
  await leaveAddedStreamsOff(CONNECTOR, further, another);
  assert.ok((await leftOut("before")).includes("trace_output"));
  assert.ok((await leftOut("second")).includes("trace_output"));
}

test("SQLite: a new source starts without the streams marked as off at first", async () => {
  initDb(":memory:");
  try {
    const store = createSqliteConnectorInstanceStore();
    await scenario({
      addSource: async (id, changes) => store.upsert(sourceRecord(id, changes)),
      unreadable: async (id) =>
        getDb().prepare("UPDATE connector_instance_config_revisions SET config_json = '[]' WHERE connector_instance_id = ?").run(id),
      register: async (declared) =>
        getDb()
          .prepare(
            "INSERT INTO connectors(connector_id, manifest, created_at) VALUES (?, ?, ?) ON CONFLICT(connector_id) DO UPDATE SET manifest = excluded.manifest"
          )
          .run(CONNECTOR, declared, NOW),
    });
  } finally {
    closeDb();
  }
});

test("PostgreSQL: a new source starts without the streams marked as off at first", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  assert.ok(configuredPostgresTestUrl);
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: configuredPostgresTestUrl,
      databaseName: `pdpp_off_at_first_${randomUUID().replaceAll("-", "")}`,
    },
    async (databaseUrl) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      const store = createPostgresConnectorInstanceStore();
      await scenario({
        addSource: (id, changes) => store.upsert(sourceRecord(id, changes)),
        unreadable: (id) =>
          postgresQuery("UPDATE connector_instance_config_revisions SET config_json = '[]'::jsonb WHERE connector_instance_id = $1", [id]),
        register: (declared) =>
          postgresQuery(
            "INSERT INTO connectors(connector_id, manifest, created_at) VALUES($1, $2::jsonb, $3) ON CONFLICT(connector_id) DO UPDATE SET manifest = excluded.manifest",
            [CONNECTOR, declared, NOW]
          ),
      });
    }
  );
});
