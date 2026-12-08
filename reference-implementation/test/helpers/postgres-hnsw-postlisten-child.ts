// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createInterface } from "node:readline";
import { closeDb } from "../../server/db.ts";
import { closePostgresStorage } from "../../server/postgres-storage.ts";
import { startServer } from "../../server/index.ts";
import { buildLogger } from "../../server/transport.ts";
import { closeTestServer } from "./close-test-server.ts";

const databaseUrl: string = process.env.PDPP_HNSW_CHILD_DATABASE_URL ?? "";
const mode = process.env.PDPP_HNSW_CHILD_MODE;
const asPort = Number(process.env.PDPP_HNSW_CHILD_AS_PORT);
const rsPort = mode === "reject" ? -1 : Number(process.env.PDPP_HNSW_CHILD_RS_PORT);

if (!databaseUrl) throw new Error("PDPP_HNSW_CHILD_DATABASE_URL is required");
if (!["normal", "reject", "late"].includes(mode ?? "")) {
  throw new Error("PDPP_HNSW_CHILD_MODE must be normal, reject, or late");
}

const input = createInterface({ input: process.stdin });
let releaseBuilder = () => {};
const builderGate = new Promise<void>((resolve) => {
  releaseBuilder = resolve;
});
let cancelled = false;
let server: Awaited<ReturnType<typeof startServer>> | undefined;
let finishPromise: Promise<void> | undefined;
let startRequested = false;
let builderStarted = false;
// The receipt a failed start writes after it has closed what it opened names each listener it closed and its port, which
// is how the parent learns the AS was bound before the start rejected, without probing a port in a race.
let closedByFailedStart: unknown;
const startLogger = Object.assign(Object.create(buildLogger({ quiet: true })), {
  warn: (...args: unknown[]) => {
    const [first] = args;
    if (typeof first === "object" && first !== null && "closed" in first) {
      closedByFailedStart = (first as { closed: unknown }).closed;
    }
  },
});

function send(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function cleanupServer(started: Awaited<ReturnType<typeof startServer>>): Promise<void> {
  if (finishPromise) return finishPromise;
  finishPromise = (async () => {
    try {
      await closeTestServer(started);
      closeDb();
      await closePostgresStorage();
      send({ type: "closed" });
    } catch (error) {
      send({ type: "cleanup-failed", name: error instanceof Error ? error.name : "unknown" });
      process.exitCode = 1;
    } finally {
      input.close();
      process.stdin.destroy();
    }
  })();
  return finishPromise;
}

function start(): void {
  if (startRequested) return;
  startRequested = true;
  void startServer({
    asPort,
    autoEnrollEligibleSchedules: false,
    databaseUrl,
    logger: startLogger,
    postgresSemanticHnswMaintenanceImpl: () => {
      builderStarted = true;
      return builderGate;
    },
    quiet: true,
    reconcilePolyfillManifests: false,
    rsPort,
    storageBackend: "postgres",
  }).then(async (started) => {
    server = started;
    if (cancelled) {
      send({ type: "late-started", asPort: started.asPort, rsPort: started.rsPort });
      await cleanupServer(started);
      return;
    }
    const [asResponse, rsResponse] = await Promise.all([
      fetch(`http://127.0.0.1:${started.asPort}/.well-known/oauth-authorization-server`),
      fetch(`http://127.0.0.1:${started.rsPort}/.well-known/oauth-protected-resource`),
    ]);
    if (cancelled) {
      await cleanupServer(started);
      return;
    }
    send({
      asPort: started.asPort,
      asStatus: asResponse.status,
      builderStarted,
      rsPort: started.rsPort,
      rsStatus: rsResponse.status,
      type: "started",
    });
  }).catch((error: unknown) => {
    process.exitCode = 1;
    send({ closed: closedByFailedStart, name: error instanceof Error ? error.name : "unknown", type: "rejected" });
  });
}

input.on("line", (line) => {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    process.exitCode = 1;
    return;
  }
  if (typeof message !== "object" || message === null || !("type" in message)) return;
  if (message.type === "probe") {
    send({ startRequested, type: "probe" });
    return;
  }
  if (message.type === "stop") {
    cancelled = true;
    releaseBuilder();
    if (server) void cleanupServer(server);
    return;
  }
  if (message.type === "start" && mode === "late") start();
});

if (mode === "late") send({ type: "waiting" });
else start();
