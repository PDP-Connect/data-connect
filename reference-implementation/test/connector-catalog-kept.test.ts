// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createConnectorInstallService, createFileConnectorInstallStore, type ConnectorCatalogEntry,
} from "../server/connector-install/index.ts";

const entry: ConnectorCatalogEntry = {
  bindings: { browser: "optional" }, config_digest: `sha256:${"b".repeat(64)}`,
  connector_id: "fixture", connector_key: "fixture", digest: `sha256:${"a".repeat(64)}`,
  tier: "supported", version: "1.0.0",
};

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

test("source catalog waits on first read and serves last verified copy while one refresh is pending", { timeout: 5_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-catalog-kept-"));
  const first = deferred<readonly ConnectorCatalogEntry[]>();
  const refresh = deferred<readonly ConnectorCatalogEntry[]>();
  const enteredFirst = deferred<void>();
  const enteredRefresh = deferred<void>();
  let calls = 0;
  const service = createConnectorInstallService({
    catalogTtlMs: 0,
    catalogLoader: () => {
      if (++calls === 1) { enteredFirst.resolve(); return first.promise; }
      enteredRefresh.resolve();
      return refresh.promise;
    },
    dataDir, registerManifest: async () => undefined, store: createFileConnectorInstallStore(dataDir),
  });
  try {
    let settled = false;
    const initial = service.displayCatalogView!().then((view) => { settled = true; return view; });
    await enteredFirst.promise;
    assert.equal(settled, false);
    first.resolve([entry]);
    const good = await initial;
    assert.equal(good.fresh, true);
    assert.ok(good.fetchedAt);

    // The registry's refresh is unresolved when all three views return.
    const reads = await Promise.all([service.displayCatalogView!(), service.displayCatalogView!(), service.displayCatalogView!()]);
    await enteredRefresh.promise;
    assert.equal(calls, 2);
    for (const kept of reads) assert.deepEqual(kept, { ...good, fresh: false });
    const waitingForVerification = service.catalogView!();
    refresh.reject(new Error("fixture: candidate catalog rejected"));
    await assert.rejects(waitingForVerification, /candidate catalog rejected/);
    assert.deepEqual(await service.displayCatalogView!(), { ...good, fresh: false });
    assert.equal(calls, 2);
  } finally {
    first.resolve([entry]);
    refresh.resolve([entry]);
    rmSync(dataDir, { recursive: true, force: true });
  }
});
