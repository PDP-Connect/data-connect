// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appReadSignal, markResourceAppRead, withResourceRequest } from "../server/app-read-scope.ts";
import {
  ConnectorUpdateReleaseChangedError, createConnectorInstallService, createFileConnectorInstallStore, type ConnectorCatalogEntry,
} from "../server/connector-install/index.ts";
import { ConnectorDownloadRefused } from "../server/connector-install/registry-fetch.ts";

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

test("an app that leaves does not end the catalog refresh that other readers share", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-catalog-app-left-"));
  const file = createFileConnectorInstallStore(dataDir);
  const seen: (AbortSignal | undefined)[] = [];
  const service = createConnectorInstallService({
    catalogLoader: async () => { seen.push(appReadSignal()); return [entry]; },
    dataDir, registerManifest: async () => undefined,
    store: { ...file, getCatalogHighWater: () => { seen.push(appReadSignal()); return file.getCatalogHighWater(); } },
  });
  try {
    await withResourceRequest(AbortSignal.abort(), true, () => { markResourceAppRead(); return service.displayCatalogView!(); });
    assert.ok(seen.length >= 2);
    assert.ok(seen.every((signal) => signal === undefined));
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("an update asked for the release the person saw is refused, with nothing installed, when the current target is another release", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-update-expected-"));
  const newer: ConnectorCatalogEntry = { ...entry, digest: `sha256:${"c".repeat(64)}`, latest: true, version: "1.1.0" };
  let registered = 0;
  const service = createConnectorInstallService({
    catalogLoader: async () => [newer],
    dataDir,
    registerManifest: async () => { registered += 1; return undefined; },
    store: createFileConnectorInstallStore(dataDir),
  });
  try {
    await assert.rejects(
      service.update("fixture", { expectDigest: entry.digest }),
      (error: unknown) => error instanceof ConnectorUpdateReleaseChangedError
        && error.code === "connector_update_release_changed"
        && /changed after this page loaded\. Nothing was updated/.test(error.message),
    );
    assert.equal(registered, 0);
    assert.deepEqual(await service.status(), []);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("an update whose shown release is withdrawn, with no replacement, is refused as changed", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-update-withdrawn-"));
  const service = createConnectorInstallService({
    catalogLoader: async () => [],
    dataDir,
    registerManifest: async () => undefined,
    store: createFileConnectorInstallStore(dataDir),
  });
  try {
    await assert.rejects(service.update("fixture", { expectDigest: entry.digest }), ConnectorUpdateReleaseChangedError);
    // Without a shown release (a repair of a missing install) there is nothing to compare: the plain message stays.
    await assert.rejects(service.update("fixture"), /no verified update target/);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("an update is refused under the lifecycle lock when the shown release stopped being current while it waited, an admin included", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-update-postlock-"));
  const current: ConnectorCatalogEntry = { ...entry, latest: true };
  const replacement: ConnectorCatalogEntry = { ...entry, digest: `sha256:${"d".repeat(64)}`, latest: true, version: "1.2.0" };
  let reads = 0;
  let installs = 0;
  const service = createConnectorInstallService({
    catalogTtlMs: 0,
    // The first read is the check before the lock, which the shown release passes; every read after it is under the lock.
    catalogLoader: async () => (++reads === 1 ? [current] : [replacement]),
    dataDir,
    installArtifact: async () => { installs += 1; throw new Error("fixture: must not install"); },
    registerManifest: async () => undefined,
    store: createFileConnectorInstallStore(dataDir),
  });
  try {
    await assert.rejects(service.update("fixture", { expectDigest: current.digest }), ConnectorUpdateReleaseChangedError);
    assert.equal(installs, 0, "nothing is downloaded or installed");
    assert.ok(reads >= 2, "the lock re-read the catalog");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a person who may only install the current release gets the changed-release refusal, not the admin-only one, when the shown release stopped being current under the lock", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-update-postlock-member-"));
  const current: ConnectorCatalogEntry = { ...entry, latest: true };
  const replacement: ConnectorCatalogEntry = { ...entry, digest: `sha256:${"d".repeat(64)}`, latest: true, version: "1.2.0" };
  let reads = 0;
  const service = createConnectorInstallService({
    catalogTtlMs: 0,
    catalogLoader: async () => (++reads === 1 ? [current] : [replacement]),
    dataDir,
    installArtifact: async () => { throw new Error("fixture: must not install"); },
    registerManifest: async () => undefined,
    store: createFileConnectorInstallStore(dataDir),
  });
  try {
    await assert.rejects(
      service.update("fixture", { currentVersionOnly: true, expectDigest: current.digest }),
      ConnectorUpdateReleaseChangedError,
    );
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a named update judges the shown release and the current-release rule from one reading of the catalog under the lock", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-update-one-reading-"));
  const shown: ConnectorCatalogEntry = { ...entry, latest: true };
  const replacement: ConnectorCatalogEntry = { ...entry, digest: `sha256:${"d".repeat(64)}`, latest: true, version: "1.2.0" };
  let reads = 0;
  const service = createConnectorInstallService({
    catalogTtlMs: 0,
    // Read 1 is the check before the lock, read 2 the one under it. A third read (the old second check) would see the
    // replacement: the release changes between the two checks.
    catalogLoader: async () => (++reads <= 2 ? [shown] : [replacement]),
    dataDir,
    installArtifact: async () => { throw new Error("fixture: reached the install"); },
    registerManifest: async () => undefined,
    store: createFileConnectorInstallStore(dataDir),
  });
  try {
    await assert.rejects(
      service.update("fixture", { currentVersionOnly: true, expectDigest: shown.digest }),
      (error: unknown) => {
        assert.notEqual((error as { code?: string }).code, "connector_version_not_current", "never the admin-only refusal for a changed release");
        assert.match((error as Error).message, /reached the install/, "the one reading said the shown release was current");
        return true;
      },
    );
    assert.equal(reads, 2, "the lock read the catalog once");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a refused connection to the registry serves the kept catalog, and without one says what was refused", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-catalog-refused-"));
  const refusal = new ConnectorDownloadRefused("ghcr.io resolves to 10.0.0.7", "connector_download_address_refused");
  let refuse = true;
  let unsound = false;
  const service = createConnectorInstallService({
    catalogRetryQuietMs: 0,
    catalogTtlMs: 0,
    catalogLoader: async () => {
      if (unsound) throw new Error("The catalog signature does not verify.");
      if (refuse) throw refusal;
      return [entry];
    },
    dataDir, registerManifest: async () => undefined, store: createFileConnectorInstallStore(dataDir),
  });
  try {
    await assert.rejects(service.catalogView!(), (error) => error === refusal);
    refuse = false;
    const good = await service.catalogView!();
    refuse = true;
    assert.deepEqual(await service.catalogView!(), { ...good, fresh: false, refused: "connector_download_address_refused" });
    unsound = true;
    await assert.rejects(service.catalogView!(), /does not verify/);
    assert.equal((await service.displayCatalogView!()).refused, undefined, "a later failure of another kind is not called a refusal");
    // The list shown to a person refreshes behind the page: let that read end before the registry changes.
    await assert.rejects(service.catalogView!(), /does not verify/);
    unsound = false;
    refuse = false;
    assert.deepEqual((await service.catalogView!({ retryToken: "again" })).refused, undefined, "a good refresh forgets the refusal");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
