// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A real reference server with one paired device, on either backend, for the tests of state changes.

import assert from "node:assert/strict";
import { COLLECTOR_PROTOCOL_VERSION } from "../../server/collector-protocol.ts";
import { getDb } from "../../server/db.ts";
import { startServer } from "../../server/index.ts";
import { postgresQuery } from "../../server/postgres-storage.ts";
import { dedicatedPostgresTestUrl } from "./dedicated-postgres-test-url.ts";
import { closeTestServer } from "./close-test-server.ts";
import { configuredPostgresTestUrl } from "./postgres-test-urls.ts";

export const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
export type Backend = "postgres" | "sqlite";
export const BACKENDS = ["sqlite", "postgres"] as const;

export function skipUnless(backend: Backend): string | false {
  return backend === "postgres" && !POSTGRES_URL ? "PDPP_TEST_POSTGRES_URL unset" : false;
}

export interface Device {
  readonly connectorInstanceId: string;
  readonly deviceId: string;
  readonly headers: Record<string, string>;
  readonly sourceInstanceId: string;
  readonly stateUrl: string;
  readonly token: string;
}

export interface Answer {
  readonly body: Record<string, unknown>;
  readonly status: number;
}

export async function request(url: string, method: string, headers: Record<string, string>, body?: unknown): Promise<Answer> {
  const response = await fetch(url, {
    headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { body: text ? (JSON.parse(text) as Record<string, unknown>) : {}, status: response.status };
}

export async function withStateServer(backend: Backend, run: (asUrl: string) => Promise<void>): Promise<void> {
  const server = await startServer({
    asPort: 0,
    quiet: true,
    rsPort: 0,
    ...(backend === "postgres"
      ? { databaseUrl: POSTGRES_URL as string, storageBackend: "postgres" as const }
      : { dbPath: ":memory:" }),
  });
  try {
    await run(`http://127.0.0.1:${server.asPort}`);
  } finally {
    await closeTestServer(server);
  }
}

export async function pairDevice(asUrl: string, localBindingName: string): Promise<Device> {
  const protocol = { "X-PDPP-Collector-Protocol": COLLECTOR_PROTOCOL_VERSION };
  const code = await request(`${asUrl}/_ref/device-exporters/enrollment-codes`, "POST", {}, {
    connector_id: "codex",
    local_binding_name: localBindingName,
  });
  assert.equal(code.status, 201, JSON.stringify(code.body));
  const enrolled = await request(`${asUrl}/_ref/device-exporters/enroll`, "POST", protocol, {
    enrollment_code: code.body.enrollment_code,
  });
  assert.equal(enrolled.status, 201, JSON.stringify(enrolled.body));
  const deviceId = String(enrolled.body.device_id);
  const sourceInstanceId = String(enrolled.body.source_instance_id);
  const token = String(enrolled.body.device_token);
  return {
    connectorInstanceId: String(enrolled.body.connector_instance_id),
    deviceId,
    headers: { ...protocol, Authorization: `Bearer ${token}` },
    sourceInstanceId,
    stateUrl: `${asUrl}/_ref/device-exporters/${encodeURIComponent(deviceId)}/source-instances/${encodeURIComponent(sourceInstanceId)}/state`,
    token,
  };
}

/** The names of the connection's rows, the server's own included. */
export async function storedRows(backend: Backend, connectorInstanceId: string): Promise<string[]> {
  if (backend === "postgres") {
    const { rows } = await postgresQuery<{ stream: string }>(
      "SELECT stream FROM connector_state WHERE connector_instance_id = $1",
      [connectorInstanceId]
    );
    return rows.map((row) => row.stream).sort();
  }
  return (
    getDb()
      .prepare("SELECT stream FROM connector_state WHERE connector_instance_id = ?")
      .all(connectorInstanceId) as { stream: string }[]
  )
    .map((row) => row.stream)
    .sort();
}

/** The device's state without the server's own rows. */
export function streamsOf(state: unknown): Record<string, unknown> {
  return Object.fromEntries(Object.entries(state as Record<string, unknown>).filter(([name]) => !name.startsWith("$")));
}
