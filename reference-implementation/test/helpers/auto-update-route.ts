// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { AutoUpdateStateStore } from "../../server/connector-install/auto-update-state.ts";
import { mountOwnerConnectorInstall } from "../../server/routes/owner-connector-install.ts";

type Payload = {
  data: { connectors: Record<string, { blocked: { at: string | null } | null; held: { at: string | null; digest: string } | null }> };
  object: string;
};
type Handler = (request: object, response: { json: (value: Payload) => void }) => Promise<void>;

/** Exercise the actual mounted read handler with a disposable test store, without starting a server. */
export async function readAutoUpdateRoute(store: AutoUpdateStateStore): Promise<Payload["data"]["connectors"]> {
  const routes = new Map<string, Handler>();
  const app = {
    get(path: string, ...handlers: unknown[]) {
      routes.set(path, handlers.at(-1) as Handler);
      return this;
    },
    post() { return this; },
  };
  const unused = () => assert.fail("unexpected route dependency");
  const guard = () => undefined;
  mountOwnerConnectorInstall(app, {
    requireAdmin: guard,
    requirePerson: guard,
    requireOwner: guard,
    requireToken: guard,
    callerIsAdmin: async () => true,
    readinessResolver: { resolve: unused, resolveMany: unused },
    handleError: (_res, error) => { throw error; },
    pdppError: unused,
    service: { autoUpdateState: store, catalog: unused, inspectSelected: unused, install: unused, status: unused, uninstall: unused, update: unused },
  });
  const handler = routes.get("/v1/owner/connector-install/auto-update");
  assert.ok(handler);
  const bodies: Payload[] = [];
  await handler({}, { json(value) { bodies.push(value); } });
  assert.equal(bodies.length, 1);
  const body = bodies[0];
  assert.equal(body?.object, "connector_auto_update");
  assert.ok(body?.data.connectors);
  return body.data.connectors;
}
