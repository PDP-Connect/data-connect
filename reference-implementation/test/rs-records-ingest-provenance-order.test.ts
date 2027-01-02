// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The route names the artifact that the records came from once, before it saves anything, and hands it to the save of
 * every record, so that a record and its origin are saved together. The saves keep the order of the lines.
 */

import assert from "node:assert/strict";
import test from "node:test";

import type { MountRsMutationContext } from "../server/routes/rs-mutation.ts";
import { mountRsRecordsIngest } from "../server/routes/rs-mutation.ts";

type RouteHandler = (req: unknown, res: unknown) => unknown | Promise<unknown>;
type MountApp = Parameters<typeof mountRsRecordsIngest>[0];

interface FakeResponse {
  body: unknown;
  end: () => void;
  headers: Record<string, string>;
  json: (body: unknown) => unknown;
  setHeader: (name: string, value: string) => unknown;
  status: (code: number) => FakeResponse;
  statusCode: number | null;
}

function makeApp(): { app: MountApp; routes: Record<string, RouteHandler[]> } {
  const routes: Record<string, RouteHandler[]> = {};
  const app = {
    post(path: string, ...handlers: unknown[]) {
      routes[path] = handlers as RouteHandler[];
      return app;
    },
  } as unknown as MountApp;
  return { app, routes };
}

function makeResponse(): FakeResponse {
  const response: FakeResponse = {
    body: undefined,
    end() {
      // This route returns JSON in the successful path.
    },
    headers: {},
    json(body) {
      response.body = body;
      return body;
    },
    setHeader(name, value) {
      response.headers[name] = value;
    },
    status(code) {
      response.statusCode = code;
      return response;
    },
    statusCode: null,
  };
  return response;
}

test("rs.records.ingest looks up the artifact once and gives it to the save of the batch", async () => {
  const events: string[] = [];
  const { app, routes } = makeApp();
  const ctx = {
    buildMutationContext: () => ({ traceId: "trace-1" }),
    emitMutationEvent: async () => undefined,
    emitMutationRequested: async () => undefined,
    getAcquisitionBatchForIngest: () => {
      events.push("look up the artifact");
      return Promise.resolve({ acquisitionMethod: "manual_upload", batchId: "batch-1" });
    },
    ingestRecord: () => Promise.reject(new Error("single-record fallback must not run")),
    ingestRecords: (
      _target: unknown,
      records: readonly Record<string, unknown>[],
      options?: { provenance?: { acquisitionMethod: string; batchId: string } }
    ) => {
      events.push(`save ${records.map(({ id }) => id)} from ${JSON.stringify(options?.provenance)}`);
      return Promise.resolve(records.map(() => ({ accepted: true, changed: true })));
    },
    rejectMutation: (_res: unknown, _req: unknown, _ctx: unknown, err: Error) => Promise.reject(err),
    requireOwner: (_req: unknown, _res: unknown, next: () => unknown) => next(),
    requireToken: (_req: unknown, _res: unknown, next: () => unknown) => next(),
    resolveOwnerConnectorNamespace: async () => ({
      connectorId: "connector-1",
      connectorInstanceId: "instance-1",
    }),
    resolveRegisteredConnectorManifest: async () => ({ streams: [{ name: "messages" }] }),
    resolveSingleConnectorIdQueryValue: (value: unknown) => (typeof value === "string" ? value : null),
    setReferenceTraceId: () => undefined,
    storageTargetForConnectorNamespace: () => ({
      connector_id: "connector-1",
      connector_instance_id: "instance-1",
    }),
  } as unknown as MountRsMutationContext;

  mountRsRecordsIngest(app, ctx);
  const routeHandlers = routes["/v1/ingest/:stream"];
  assert.ok(routeHandlers, "ingest route must be mounted");
  const handler = routeHandlers.at(-1);
  assert.ok(handler, "ingest route handler must be mounted");
  const response = makeResponse();
  await handler(
    {
      body: '{"id":"r1","key":"r1"}\n{"id":"r2","key":"r2"}',
      headers: {},
      params: { stream: "messages" },
      // requireToken is not run when the handler is called directly; the route needs the signed-in person.
      tokenInfo: { subject_id: "sub_ingest_probe" },
      query: { connector_id: "connector-1", connector_instance_id: "instance-1" },
    },
    response
  );

  assert.deepEqual(events, [
    "look up the artifact",
    'save r1,r2 from {"acquisitionMethod":"manual_upload","batchId":"batch-1"}',
  ]);
  assert.deepEqual(response.body, {
    errors: [],
    outcomes: ["applied", "applied"],
    records_accepted: 2,
    records_attempted: 2,
    records_conflicted: 0,
    records_rejected: 0,
    rejections: [],
    stream: "messages",
  });
});
