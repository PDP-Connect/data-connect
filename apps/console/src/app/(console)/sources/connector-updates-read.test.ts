// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { ConnectorInstallSnapshot } from "../lib/connector-install-contract.ts";
import { parseConnectorAutoUpdate } from "../lib/connector-auto-update-contract.ts";
import { readServerData } from "../lib/server-read.ts";

// The package catalog comes from a remote registry. Offline, or with a slow
// registry, that read can take tens of seconds. The "updates ready" read is
// optional, so it must give up quickly instead of holding the page open.
const neverSettles = new Promise<never>(() => {});
let keptSnapshot: ConnectorInstallSnapshot | undefined;
let freshSnapshot: ConnectorInstallSnapshot | undefined;
let autoUpdate: ReturnType<typeof parseConnectorAutoUpdate> = null;
let autoPending = false;
let freshAfterMs = 0;
let accounts: "ready" | "failed" | "pending" = "ready";
const updatesRead = (async () => {
  mock.module("../lib/connector-install-client.ts", {
    exports: { getConnectorAutoUpdate: async () => autoPending ? neverSettles : autoUpdate, getConnectorInstallSnapshot: async ({ preferKept }: { preferKept?: boolean }) => {
      if (!preferKept && freshAfterMs) await new Promise((resolve) => setTimeout(resolve, freshAfterMs));
      return (preferKept ? keptSnapshot : freshSnapshot) ?? neverSettles;
    } },
  });
  mock.module("../lib/ref-client.ts", {
    exports: {
      CONNECTOR_SUMMARY_PAGE_LIMIT_MAX: 100,
      listConnectorSummaries: async () => {
        if (accounts === "pending") return neverSettles;
        if (accounts === "failed") throw new Error("accounts unavailable");
        return {
          data: [
            { connector_id: "northwind", connector_instance_id: "live", display_name: "Work", status: "active" },
            { connector_id: "northwind", connector_instance_id: "old", display_name: "Removed", status: "revoked", source_visibility: "archived" },
          ],
          has_more: false,
        };
      },
    },
  });
  return await import("./connector-updates-read.ts");
})();

test("the updates read gives up when the package catalog does not answer in time", async () => {
  const { readConnectorUpdates } = await updatesRead;
  const started = Date.now();
  await assert.rejects(readConnectorUpdates({ deadlineMs: 50 }), /did not answer within 50 ms/);
  assert.ok(Date.now() - started < 1000);
});

test("the Data sources page reports unavailable when its package read times out", async () => {
  const { withinDeadline } = await updatesRead;
  const { readUpdatesReadySafely } = await import("./updates-ready-model.ts");
  assert.equal(await readUpdatesReadySafely(() => withinDeadline(neverSettles, 50)), "unavailable");
});

test("a data source page marks its update check unavailable when the catalog times out", async () => {
  const { readConnectorUpdates } = await updatesRead;
  const { buildSourceUpdateModel } = await import("./[connector]/source-update-view-model.ts");
  assert.equal(await buildSourceUpdateModel("spotify", "Spotify", () => readConnectorUpdates({ deadlineMs: 50 })), "unavailable");
});

test("a kept catalog answers the source page within its original deadline", async () => {
  const { readConnectorUpdates } = await updatesRead;
  const catalog = [{ connector_id: "fixture", connector_key: "fixture", latest: true }] as unknown as ConnectorInstallSnapshot["catalog"];
  keptSnapshot = { catalog, localSources: [], status: [], catalogNotFresh: { fetchedAt: "2026-01-01T00:00:00Z" } };
  try {
    const read = await readServerData(readConnectorUpdates({ deadlineMs: 50 }));
    assert.ok(read.available);
    assert.equal(read.data.snapshot, keptSnapshot);
  } finally {
    keptSnapshot = undefined;
  }
});

test("a matching hold survives a large catalog and a removed account of the same service", async () => {
  const { readConnectorUpdates } = await updatesRead;
  const { buildSourceUpdateModel } = await import("./[connector]/source-update-view-model.ts");
  const digest = "sha256:" + "b".repeat(64);
  const target = { bindings: {}, connector_id: "northwind", connector_key: "northwind", latest: true, digest, version: "1.0.1" };
  const others = Array.from({ length: 2899 }, (_, i) => ({ ...target, connector_id: `other-${i}`, connector_key: `other-${i}` }));
  keptSnapshot = {
    catalog: [...others, target],
    status: [{
      connector_id: "northwind", version: "0.1.30", digest: "sha256:" + "a".repeat(64), bindings: {},
      activated_at: null, config_digest: "config", entrypoint_sha256: "entry", manifest_sha256: "manifest",
      provenance_sha256: "origin", registry: "registry.example", repository: "library/northwind",
    }],
  };
  autoUpdate = parseConnectorAutoUpdate({ object: "connector_auto_update", data: { enabled: true, connectors: {
    northwind: { held: { digest, version: target.version, reason: "renames_records", kinds: [] } },
  } } });
  try {
    const model = await buildSourceUpdateModel("northwind", "Work", readConnectorUpdates);
    assert.ok(model && model !== "unavailable");
    assert.equal(model.held?.reason, "renames_records");
    assert.deepEqual(model.otherSources, []);
    accounts = "failed";
    const partial = await buildSourceUpdateModel("northwind", "Work", readConnectorUpdates);
    assert.deepEqual(partial, { ...model, accountsIncomplete: true });
    accounts = "ready";
    // The server can hand out yesterday’s list while it refreshes. A hold for a newer release
    // must not disappear just because the kept list still calls the installed version latest.
    freshSnapshot = keptSnapshot;
    keptSnapshot = {
      ...freshSnapshot, catalogNotFresh: { fetchedAt: null },
      catalog: [...others, { ...target, digest: freshSnapshot.status[0]!.digest, version: "0.1.30" }],
    };
    const refreshed = await buildSourceUpdateModel("northwind", "Work", () => readConnectorUpdates({ connectorId: "northwind" }));
    assert.deepEqual(refreshed, model);
    autoUpdate = { enabled: true, connectors: new Map() };
    const automatic = await buildSourceUpdateModel("northwind", "Work", () => readConnectorUpdates({ connectorId: "northwind" }));
    assert.deepEqual(automatic, { ...model, held: null, automatic: true });
    const newest = freshSnapshot;
    freshSnapshot = undefined;
    const overdue = await buildSourceUpdateModel("northwind", "Work", () => readConnectorUpdates({ connectorId: "northwind", deadlineMs: 50 }));
    assert.equal(overdue, "unavailable");
    keptSnapshot = newest;
    accounts = "pending";
    const slow = await buildSourceUpdateModel("northwind", "Work", () => readConnectorUpdates({ deadlineMs: 50 }));
    assert.deepEqual(slow, { ...automatic, accountsIncomplete: true });
    accounts = "ready";
    autoPending = true;
    const unknown = await buildSourceUpdateModel("northwind", "Work", () => readConnectorUpdates({ deadlineMs: 50 }));
    assert.deepEqual(unknown, { ...model, held: null }, "a slow setting still offers Update without promising an automatic install");
    // The setting hangs and the kept list is out of date: the refresh still gets half of the time.
    freshSnapshot = newest;
    keptSnapshot = {
      ...newest, catalogNotFresh: { fetchedAt: null },
      catalog: [...others, { ...target, digest: newest.status[0]!.digest, version: "0.1.30" }],
    };
    freshAfterMs = 150;
    const settled = () => new Promise((resolve) => setImmediate(resolve));
    mock.timers.enable({ apis: ["setTimeout"] });
    const both = buildSourceUpdateModel("northwind", "Work", () => readConnectorUpdates({ connectorId: "northwind", deadlineMs: 300 }));
    for (let passed = 0; passed < 300; passed += 50) {
      await settled();
      mock.timers.tick(50);
    }
    assert.deepEqual(await both, { ...model, held: null });
  } finally {
    mock.timers.reset();
    freshAfterMs = 0;
    freshSnapshot = undefined;
    accounts = "ready";
    keptSnapshot = undefined;
    autoPending = false;
    autoUpdate = null;
  }
});
