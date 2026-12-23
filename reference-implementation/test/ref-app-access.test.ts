// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { mountRefAppAccess, type AppAccessRouteContext } from "../server/routes/ref-app-access.ts";
import { type AppAccess, projectAppAccess } from "../lib/app-access.ts";
import { scopeFor } from "./helpers/scope-for.ts";

function mount(apps: AppAccess[] = []) {
  const routes = new Map<string, unknown[]>();
  const gate = () => undefined;
  const readAuthority = () => undefined;
  const errors: { status: number; code: string }[] = [];
  const ctx: AppAccessRouteContext = {
    requireOwnerSession: gate,
    requireReadAuthority: readAuthority,
    ownerSubjectId: () => "owner",
    ownerScope: () => scopeFor("owner"),
    list: async () => apps,
    listRegisteredConnectorManifests: async () => ({ data: [] }),
    warn: () => undefined,
    pdppError: (_res, status, code) => {
      errors.push({ status, code });
    },
    handleError: (_res, err) => {
      throw err;
    },
  };
  mountRefAppAccess(
    {
      get: (path, ...handlers) => routes.set(`GET ${path}`, handlers),
    },
    ctx,
  );
  return { routes, gate, readAuthority, errors, ctx };
}

type Handler = (
  req: { headers: Record<string, string> },
  res: { json: (body: unknown) => unknown },
) => Promise<unknown>;

test("the app access routes use the owner session gate, and questions also require read authority", async () => {
  const { routes, gate, readAuthority } = mount();
  assert.deepEqual(routes.get("GET /_ref/app-access/connect-questions")?.slice(0, 2), [gate, readAuthority]);
  assert.equal(routes.get("GET /_ref/app-access")?.[0], gate);
  const handler = routes.get("GET /_ref/app-access")?.[1] as Handler;
  let output: unknown;
  await handler(
    { headers: {} },
    {
      json: (body) => {
        output = body;
      },
    },
  );
  assert.deepEqual(output, { object: "list", data: [], has_more: false });
});

function appWithConnectorGrant(): AppAccess {
  const [app] = projectAppAccess([{
    grant_id: "g",
    client_id: "app",
    status: "active",
    issued_at: "2026-01-01T00:00:00Z",
    expires_at: null,
    grant_json: { source: { kind: "connector", id: "heb" } },
    storage_binding_json: null,
    trust_signal_json: null,
    metadata_json: null,
  }], [], [], [], "2026-01-02T00:00:00Z");
  assert.ok(app);
  return app;
}

test("the access list supplies the installed manifest name for a connector without an account", async () => {
  const { routes, ctx } = mount([appWithConnectorGrant()]);
  const manifests = [{
    connector_id: "https://registry.pdpp.dev/connectors/heb",
    display_name: "H-E-B",
  }];
  ctx.listRegisteredConnectorManifests = async () => ({ data: manifests, unreadable_connector_ids: [] });

  const handler = routes.get("GET /_ref/app-access")?.[1] as Handler;
  const response = await handler({ headers: {} }, { json: (body) => body }) as { data: AppAccess[] };
  assert.equal(response.data[0]?.sources[0]?.connector_display_name, "H-E-B");
});

test("the access list returns permissions when the manifest catalog read fails", async () => {
  const app = appWithConnectorGrant();
  const { routes, ctx } = mount([app]);
  const failure = new Error("Manifest catalog unavailable");
  const warnings: unknown[] = [];
  ctx.warn = (error) => warnings.push(error);
  ctx.listRegisteredConnectorManifests = async () => {
    throw failure;
  };

  const handler = routes.get("GET /_ref/app-access")?.[1] as Handler;
  assert.deepEqual(await handler({ headers: {} }, { json: (body) => body }), {
    object: "list",
    data: [app],
    has_more: false,
  });
  assert.deepEqual(warnings, [failure]);
});
