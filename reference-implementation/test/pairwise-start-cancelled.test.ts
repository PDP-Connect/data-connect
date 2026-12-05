// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { configureNativeManifest } from "../server/auth.ts";
import { closeDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { createPairwiseShutdownHandle } from "../server/pairwise-as-bindings.ts";
import { closePostgresStorage } from "../server/postgres-storage.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

function accepts(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

// A shutdown that arrives after the AS has bound and before the identity step runs must stop the start. Leaving the
// AS listening with no identity context, and going on to build the RS, would serve token checks that cannot carry
// the app handles.
test("a shutdown before the identity step stops the start and leaves neither listener serving", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pairwise-start-cancelled-"));
  const asPort = await freePort();
  const rsPort = await freePort();
  const shutdown = createPairwiseShutdownHandle();
  shutdown.abort("shutdown");
  try {
    await assert.rejects(
      startServer({
        asPort,
        dbPath: join(dir, "pdpp.sqlite"),
        pairwiseShutdown: shutdown,
        preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
        quiet: true,
        reconcilePolyfillManifests: false,
        rsPort,
        startClientEventDeliveryWorker: false,
        ...TEST_INTROSPECTION_SERVER_OPTS,
      } as Parameters<typeof startServer>[0]),
      /pairwise/iu,
      "the start fails as a cancelled start"
    );
    assert.equal(await accepts(asPort), false, "the AS listener is closed");
    assert.equal(await accepts(rsPort), false, "the RS was never started");
  } finally {
    configureNativeManifest(null);
    await closePostgresStorage();
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});
