// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../../server/index.ts";
import { closeTestServer } from "./close-test-server.ts";

export async function startServerWithPrivateUploads(options: Parameters<typeof startServer>[0]) {
  const scratchDir = await mkdtemp(join(tmpdir(), "pdpp-test-uploads-"));
  const server = await startServer({ ...options, importBaseDir: join(scratchDir, "imports") });
  return {
    server,
    async close() {
      await closeTestServer(server);
      assert.equal((await server.controller.drainActiveRuns(10_000)).timedOut, 0, "syncs must end before removing their uploads");
      await rm(scratchDir, { force: true, recursive: true });
    },
  };
}
