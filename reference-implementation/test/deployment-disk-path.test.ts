// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { collectDeploymentDiagnostics, type DeploymentDiagnosticsRuntimeDeps } from "../server/deployment-diagnostics.ts";

const deps: DeploymentDiagnosticsRuntimeDeps = {
  computeIndexState: () => { throw new Error("No embedding backend in this fixture"); },
  getBackend: () => null,
  getConfiguredNativeManifest: () => null,
  getConnectorManifest: async () => null,
  getDb: () => null,
  getDiskHeadroom: () => ({ path: "/data", free_bytes: 20 * 1024 ** 3, total_bytes: 100 * 1024 ** 3 }),
  listRegisteredConnectorIds: async () => [],
};

test("configured PostgreSQL disk is probed separately, absent or inaccessible stays unmeasured", async () => {
  const folder = await mkdtemp(join(tmpdir(), "pdpp-disk-probe-"));
  try {
    const pg = { PDPP_STORAGE_BACKEND: "postgres" };
    const read = (env: Record<string, string>) => collectDeploymentDiagnostics(deps, { dbPath: "/data", env });
    const measured = await read({ ...pg, PDPP_PG_DISK_PATH: folder });
    const db = measured.disk_headroom.find(disk => disk.mount_label === "postgres");
    assert.equal(db?.path, folder);
    assert.equal(typeof db?.free_bytes, "number");
    assert.equal(measured.disk_headroom.length, 2);
    const missingPath = join(folder, "not-mounted");
    const missing = await read({ ...pg, PDPP_PG_DISK_PATH: missingPath });
    assert.deepEqual(missing.disk_headroom.find(disk => disk.mount_label === "postgres"), {
      path: missingPath, mount_label: "postgres", free_bytes: null, total_bytes: null,
    });
    assert.equal((await read(pg)).disk_headroom.length, 1);
    assert.equal((await read({ PDPP_STORAGE_BACKEND: "sqlite", PDPP_PG_DISK_PATH: folder })).disk_headroom.length, 1);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
