// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DirectoryLockBusyError } from "../server/connector-install/directory-lock.ts";
import { createDbAutoUpdateStateStore } from "../server/connector-install/auto-update-state.ts";
import { ConnectorNotInstalledError, ConnectorSyncRunningError, type ConnectorInstallRecord } from "../server/connector-install/index.ts";
import { ConnectorDownloadRefused } from "../server/connector-install/registry-fetch.ts";
import { createManualUpdateBatchRunner, type ManualUpdateRow } from "../server/connector-install/update-batch.ts";
import { closeDb, initDb } from "../server/db.ts";
import { mountOwnerConnectorInstall } from "../server/routes/owner-connector-install.ts";

const batchPath = "/v1/owner/connector-install/update-batch";
const digest = `sha256:${"a".repeat(64)}`;

type Route = (req: unknown, res: unknown) => Promise<void>;

test("an owner can leave during Update all and find all three SQLite-backed results on return", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-update-batch-"));
  closeDb();
  initDb(join(dir, "pdpp.sqlite"));
  const state = createDbAutoUpdateStateStore();
  const started: string[] = [];
  let resume = () => {};
  const first = new Promise<void>((resolve) => { resume = resolve; });
  const routes = new Map<string, Route>();
  const app = {
    get(path: string, ...handlers: unknown[]) { routes.set(`GET ${path}`, handlers.at(-1) as Route); return this; },
    post(path: string, ...handlers: unknown[]) { routes.set(`POST ${path}`, handlers.at(-1) as Route); return this; },
  };
  const guard = () => {};
  mountOwnerConnectorInstall(app as never, {
    callerIsAdmin: async () => false,
    canContinueManualUpdate: async () => true,
    handleError: () => assert.fail("unexpected connector update error"),
    pdppError: (response, status, code) => {
      (response as { status: (value: number) => { json: (body: unknown) => void } }).status(status).json({ code });
    },
    readinessResolver: { resolve: () => assert.fail("unexpected readiness read"), resolveMany: () => assert.fail("unexpected readiness read") },
    requireAdmin: guard,
    requireOwner: guard,
    requirePerson: guard,
    requireToken: guard,
    service: {
      autoUpdateState: state,
      catalog: async () => [],
      inspectSelected: async () => ({ status: "none" }),
      install: async () => assert.fail("unexpected install"),
      status: async () => [],
      uninstall: async () => assert.fail("unexpected uninstall"),
      async update(id, options) {
        assert.equal(options?.currentVersionOnly, true);
        assert.equal(options?.expectDigest, digest);
        started.push(id);
        if (id === "one") await first;
        if (id === "two") throw new Error("Connector has no verified update target.");
        return {} as ConnectorInstallRecord;
      },
    },
  });
  // Real HTTP transport for the mounted handlers. A fixed synthetic scope stands in for the
  // production signed-in guard; that guard's registration is covered by connector-install.test.ts.
  const server = createServer((req, res) => {
    void (async () => {
      const route = routes.get(`${req.method} ${req.url}`);
      if (!route) { res.writeHead(404).end(); return; }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
      const response = {
        status(code: number) { res.statusCode = code; return response; },
        json(payload: unknown) { res.end(JSON.stringify(payload)); },
      };
      await route({ body, readAuthority: { reader: { subjectId: "synthetic-person" } } }, response);
    })().catch(() => { res.writeHead(500).end(); });
  });
  try {
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}${batchPath}`;
    const start = () => fetch(url, {
      body: JSON.stringify({ connectors: ["one", "two", "three"].map((connector_id) => ({ connector_id, digest })) }),
      headers: { "content-type": "application/json", connection: "close" },
      method: "POST",
    });
    const response = await start();
    assert.equal(response.status, 202);
    const accepted = ((await response.json()) as { data: unknown }).data as { id: string; rows: ManualUpdateRow[] };
    assert.deepEqual(accepted.rows.map((row) => row.status), ["waiting", "waiting", "waiting"]);
    // The first HTTP connection is closed; a fresh request retrieves the same admitted batch.
    const duplicate = await start();
    assert.equal(duplicate.status, 202);
    assert.equal(((await duplicate.json()) as { data: { id: string } }).data.id, accepted.id);
    resume();
    const deadline = Date.now() + 2000;
    for (;;) {
      // biome-ignore lint/performance/noAwaitInLoops: Poll only after the previous durable read.
      const persisted = await state.manualBatch?.read();
      if (persisted?.batch?.rows.every((row) => row.status === "done" || row.status === "failed")) break;
      assert.ok(Date.now() < deadline, "the disconnected client's batch must finish");
      // biome-ignore lint/performance/noAwaitInLoops: Yield while the server advances the batch.
      await delay(5);
    }
    const returned = await fetch(url, { headers: { connection: "close" } });
    assert.equal(returned.status, 200);
    const returnedBody = (await returned.json()) as { data: unknown };
    const final = returnedBody.data as { id: string; rows: ManualUpdateRow[] };
    assert.equal(final.id, accepted.id);
    assert.deepEqual(started, ["one", "two", "three"]);
    assert.deepEqual(final.rows.map((row) => row.status), ["done", "failed", "done"]);
    assert.equal(final.rows[1]?.status === "failed" && final.rows[1].reason, "no_target");
    assert.equal(Object.hasOwn(final, "person"), false);
    // Through the real boundary: the console reads the server's own answer, so a row or reason the server changes fails here.
    const consoleLib = ["..", "..", "apps", "console", "src", "app", "(console)", "lib"].join("/");
    const contract: { parseConnectorUpdateBatch: (body: unknown) => { rows: { connector_id: string; reason?: string; status: string }[] } | null } =
      await import(`${consoleLib}/connector-install-contract.ts`);
    const seen = contract.parseConnectorUpdateBatch(returnedBody);
    assert.deepEqual(seen?.rows.map((row) => [row.connector_id, row.status, row.reason]), [["one", "done", undefined], ["two", "failed", "no_target"], ["three", "done", undefined]]);

    // Simulate a previous host shutting down after marking one row as updating.
    const store = state.manualBatch;
    assert.ok(store);
    const previous = await store.read();
    assert.ok(previous.batch);
    assert.ok(await store.compareAndWrite(previous.version, {
      ...previous.batch,
      rows: [
        { connector_id: "one", status: "done" },
        { connector_id: "two", status: "updating" },
        { connector_id: "three", status: "waiting" },
      ],
    }));
    const restarted = createManualUpdateBatchRunner(
      store, async () => assert.fail("do not replay old effects"), () => assert.fail("no changes"), async () => true,
    );
    const afterRestart = await restarted.read("synthetic-person");
    assert.deepEqual(afterRestart?.rows, [
      { connector_id: "one", status: "done" },
      { connector_id: "two", status: "failed", reason: "interrupted" },
      { connector_id: "three", status: "failed", reason: "not_started" },
    ]);
    assert.deepEqual((await store.read()).batch?.rows, afterRestart?.rows);
  } finally {
    resume();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("an admin demoted after the batch starts, before a package changes, changes no package", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-update-batch-demote-"));
  closeDb();
  initDb(join(dir, "pdpp.sqlite"));
  try {
    const store = createDbAutoUpdateStateStore().manualBatch;
    assert.ok(store);
    let admin = true;
    // The demotion lands during the status write that precedes the first package change.
    const demotingStore: typeof store = {
      ...store,
      compareAndWrite: async (version, batch) => {
        const written = await store.compareAndWrite(version, batch);
        if (batch.rows.some((row) => row.status === "updating")) admin = false;
        return written;
      },
    };
    const updated: string[] = [];
    const runner = createManualUpdateBatchRunner(
      demotingStore,
      async (id) => { updated.push(id); return {} as ConnectorInstallRecord; },
      () => { assert.fail("nothing changed, so nothing is announced"); },
      async () => admin,
    );
    await runner.start("person-a", [{ connector_id: "one" }, { connector_id: "two" }]);
    const deadline = Date.now() + 2000;
    for (;;) {
      // biome-ignore lint/performance/noAwaitInLoops: Observe each durable result before testing completion.
      const batch = await runner.read("person-a");
      if (batch && batch.rows.every((row) => row.status === "failed")) {
        assert.deepEqual(batch.rows.map((row) => row.reason), ["not_allowed", "not_allowed"]);
        break;
      }
      assert.ok(Date.now() < deadline, "the batch should end");
      // biome-ignore lint/performance/noAwaitInLoops: Yield to the batch.
      await delay(5);
    }
    assert.deepEqual(updated, [], "no package changed after the demotion");
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("the batch hands the installer a check that runs just before the package changes, and its refusal ends the row", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-update-batch-effect-"));
  closeDb();
  initDb(join(dir, "pdpp.sqlite"));
  try {
    const store = createDbAutoUpdateStateStore().manualBatch;
    assert.ok(store);
    let admin = true;
    const asked: boolean[] = [];
    const runner = createManualUpdateBatchRunner(
      store,
      async (_id, options) => {
        // The installer asks at its effect boundary; the person was demoted while it prepared.
        admin = false;
        asked.push(await (options?.mayChange?.() ?? Promise.resolve(true)));
        throw Object.assign(new Error("The person who asked for this change may no longer make it."), { code: "connector_change_not_allowed" });
      },
      () => { assert.fail("nothing changed"); },
      async () => admin,
    );
    await runner.start("person-a", [{ connector_id: "one" }]);
    const deadline = Date.now() + 2000;
    for (;;) {
      // biome-ignore lint/performance/noAwaitInLoops: Observe each durable result before testing completion.
      const batch = await runner.read("person-a");
      if (batch?.rows.every((row) => row.status === "failed")) {
        assert.deepEqual(batch.rows.map((row) => row.reason), ["not_allowed"]);
        break;
      }
      assert.ok(Date.now() < deadline, "the batch should end");
      // biome-ignore lint/performance/noAwaitInLoops: Yield to the batch.
      await delay(5);
    }
    assert.deepEqual(asked, [false], "the check the installer was given answers for the live admin state");
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("a row for a data source that was removed after the batch was queued fails with its own reason and installs nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-update-batch-removed-"));
  closeDb();
  initDb(join(dir, "pdpp.sqlite"));
  try {
    const store = createDbAutoUpdateStateStore().manualBatch;
    assert.ok(store);
    const runner = createManualUpdateBatchRunner(
      store,
      async () => { throw new ConnectorNotInstalledError(); },
      () => { assert.fail("nothing changed"); },
      async () => true,
    );
    await runner.start("person-a", [{ connector_id: "gone" }]);
    const deadline = Date.now() + 2000;
    for (;;) {
      // biome-ignore lint/performance/noAwaitInLoops: Observe each durable result before testing completion.
      const batch = await runner.read("person-a");
      if (batch?.rows.every((row) => row.status === "failed")) {
        assert.deepEqual(batch.rows.map((row) => row.reason), ["not_installed"]);
        break;
      }
      assert.ok(Date.now() < deadline, "the batch should end");
      // biome-ignore lint/performance/noAwaitInLoops: Yield to the batch.
      await delay(5);
    }
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("a row for a data source with a sync running fails with its own reason, and the console reads that reason", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-update-batch-sync-"));
  closeDb();
  initDb(join(dir, "pdpp.sqlite"));
  try {
    const store = createDbAutoUpdateStateStore().manualBatch;
    assert.ok(store);
    const runner = createManualUpdateBatchRunner(
      store,
      async () => { throw new ConnectorSyncRunningError(); },
      () => { assert.fail("nothing changed"); },
      async () => true,
    );
    await runner.start("person-a", [{ connector_id: "busy" }]);
    const deadline = Date.now() + 2000;
    for (;;) {
      // biome-ignore lint/performance/noAwaitInLoops: Observe each durable result before testing completion.
      const batch = await runner.read("person-a");
      if (batch?.rows.every((row) => row.status === "failed")) {
        assert.deepEqual(batch.rows.map((row) => row.reason), ["sync_running"]);
        const consoleLib = ["..", "..", "apps", "console", "src", "app", "(console)", "lib"].join("/");
        const contract: { parseConnectorUpdateBatch: (body: unknown) => { rows: { reason?: string }[] } | null } =
          await import(`${consoleLib}/connector-install-contract.ts`);
        assert.deepEqual(contract.parseConnectorUpdateBatch({ data: batch, object: "connector_update_batch" })?.rows.map((row) => row.reason), ["sync_running"]);
        break;
      }
      assert.ok(Date.now() < deadline, "the batch should end");
      // biome-ignore lint/performance/noAwaitInLoops: Yield to the batch.
      await delay(5);
    }
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("a row whose download was refused keeps what was refused, stored and as the console reads it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-update-batch-refused-"));
  closeDb();
  initDb(join(dir, "pdpp.sqlite"));
  try {
    const store = createDbAutoUpdateStateStore().manualBatch;
    assert.ok(store);
    const runner = createManualUpdateBatchRunner(
      store,
      async () => { throw new ConnectorDownloadRefused("ghcr.io resolves to 10.0.0.7", "connector_download_address_refused"); },
      () => { assert.fail("nothing changed"); },
      async () => true,
    );
    await runner.start("person-a", [{ connector_id: "refused" }]);
    const deadline = Date.now() + 2000;
    for (;;) {
      // biome-ignore lint/performance/noAwaitInLoops: Observe each durable result before testing completion.
      const batch = await runner.read("person-a");
      if (batch?.rows.every((row) => row.status === "failed")) {
        assert.deepEqual(batch.rows.map((row) => row.reason), ["download_address_refused"]);
        const consoleLib = ["..", "..", "apps", "console", "src", "app", "(console)", "lib"].join("/");
        const contract: { parseConnectorUpdateBatch: (body: unknown) => { rows: { reason?: string }[] } | null } =
          await import(`${consoleLib}/connector-install-contract.ts`);
        assert.deepEqual(contract.parseConnectorUpdateBatch({ data: batch, object: "connector_update_batch" })?.rows.map((row) => row.reason), ["download_address_refused"]);
        break;
      }
      assert.ok(Date.now() < deadline, "the batch should end");
      // biome-ignore lint/performance/noAwaitInLoops: Yield to the batch.
      await delay(5);
    }
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("a second person neither sees nor joins another person's running Update all", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-update-batch-two-"));
  closeDb();
  initDb(join(dir, "pdpp.sqlite"));
  let resume = () => {};
  const held = new Promise<void>((resolve) => { resume = resolve; });
  try {
    const store = createDbAutoUpdateStateStore().manualBatch;
    assert.ok(store);
    const runner = createManualUpdateBatchRunner(
      store,
      async () => { await held; return { status: "updated" } as never; },
      () => false,
      async () => true,
    );
    const started = await runner.start("person-a", [{ connector_id: "one", digest }]);
    assert.notEqual(started, "busy");
    const seenByB = await runner.read("person-b");
    assert.equal(seenByB, null);
    const startedByB = await runner.start("person-b", [{ connector_id: "two", digest }]);
    assert.equal(startedByB, "busy");
    const seenByA = await runner.read("person-a");
    assert.deepEqual(seenByA?.rows.map((row) => row.connector_id), ["one"]);
  } finally {
    resume();
    await delay(20);
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("SQLite-backed Update all waits for a held install fence and finishes five rows serially", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-update-batch-lock-"));
  closeDb();
  initDb(join(dir, "pdpp.sqlite"));
  try {
    const store = createDbAutoUpdateStateStore().manualBatch;
    assert.ok(store);
    let held = true;
    let concurrent = 0;
    const completed: string[] = [];
    const runner = createManualUpdateBatchRunner(store, async (id) => {
      if (held) throw new DirectoryLockBusyError(".connector-install.lock", "Another connector installation is in progress.");
      held = true;
      concurrent++;
      assert.equal(concurrent, 1);
      await delay(0);
      completed.push(id);
      concurrent--;
      held = false;
      return {} as ConnectorInstallRecord;
    }, () => {}, async () => true, {
      attempts: 2,
      pause: async () => {
        const rows = (await store.read()).batch?.rows;
        assert.deepEqual(rows?.map((row) => row.status), Array(5).fill("waiting"));
        held = false;
      },
    });
    const ids = ["one", "two", "three", "four", "five"];
    await runner.start("synthetic-person", ids.map((connector_id) => ({ connector_id })));
    const deadline = Date.now() + 2000;
    for (;;) {
      // biome-ignore lint/performance/noAwaitInLoops: Observe each durable result before testing completion.
      const batch = await runner.read("synthetic-person");
      if (batch && batch.rows.every((row) => row.status === "done" || row.status === "failed")) {
        assert.deepEqual(batch.rows.map((row) => row.status), Array(5).fill("done"));
        break;
      }
      assert.ok(Date.now() < deadline, "the serial batch should complete");
      // biome-ignore lint/performance/noAwaitInLoops: Yield to the batch.
      await delay(5);
    }
    assert.deepEqual(completed, ids);
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});
