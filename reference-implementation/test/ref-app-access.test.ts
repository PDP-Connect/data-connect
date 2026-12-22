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
    endAccess: async () => ({ ended_grant_ids: [] }),
    getPackage: async () => null,
    applyRevokeSideEffects: async () => undefined,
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
      post: (path, ...handlers) => routes.set(`POST ${path}`, handlers),
    },
    ctx,
  );
  return { routes, gate, readAuthority, errors, ctx };
}

type Handler = (
  req: { headers: Record<string, string>; body?: unknown },
  res: { json: (body: unknown) => unknown },
) => Promise<unknown>;

test("the app access routes use the owner session gate, and questions also require read authority", async () => {
  const { routes, gate, readAuthority } = mount();
  assert.deepEqual(routes.get("GET /_ref/app-access/connect-questions")?.slice(0, 2), [gate, readAuthority]);
  assert.equal(routes.get("GET /_ref/app-access")?.[0], gate);
  assert.equal(routes.get("POST /_ref/app-access/remove")?.[0], gate);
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

test("app removal rejects forged owner scope and malformed inputs before a write", async () => {
  const { routes, errors, ctx } = mount();
  let writes = 0;
  ctx.endAccess = async () => {
    writes += 1;
    return { ended_grant_ids: [] };
  };
  const handler = routes.get("POST /_ref/app-access/remove")?.[1] as Handler;
  for (const body of [
    { client_ids: [], pdpp_disposition: "keep" },
    { client_ids: ["other_owners_registration"], pdpp_disposition: "keep" },
    { client_ids: ["app"], pdpp_disposition: "keep", source: { id: "mail" } },
    { client_ids: ["app"] },
  ]) {
    await handler({ headers: {}, body }, { json: () => undefined });
  }
  assert.deepEqual(errors, [
    { status: 400, code: "invalid_request" },
    { status: 403, code: "permission_error" },
    { status: 400, code: "invalid_request" },
    { status: 400, code: "invalid_request" },
  ]);
  assert.equal(writes, 0);
});

test("removing a web-address app ends all selected ids and no neighbouring product", async () => {
  const make = (id: string, grant: string): AppAccess => ({
    client_id: id,
    client_name: "ChatGPT",
    domain_control_verified: true,
    reads_last_7_days: 0,
    return_host: "chatgpt.com",
    returns_to_this_computer: false,
    sources: [
      {
        active_grant_ids: [grant],
        expires_at: null,
        first_issued_at: "2026-01-01T00:00:00Z",
        grant_ids: [grant],
        in_force: true,
        kinds: ["messages"],
        last_read_at: null,
        package_ids: [],
        source: { connection_id: null, connector_id: "mail", id: "mail", kind: "connector" },
        stopped_at: null,
        stopped_reason: null,
      },
    ],
  });
  const ids = ["https://chatgpt.com/chat", "https://chatgpt.com/chat-v2"] as const;
  const { routes, ctx } = mount([
    make(ids[0], "chat1"),
    make(ids[1], "chat2"),
    make("https://chatgpt.com/codex", "codex"),
  ]);
  const ended: string[] = [];
  ctx.endAccess = (_scope, ids) => {
    ended.push(...ids.grantIds);
    return Promise.resolve({ ended_grant_ids: ids.grantIds });
  };
  const handler = routes.get("POST /_ref/app-access/remove")?.[1] as Handler;
  await handler({ body: { client_ids: ids, pdpp_disposition: "keep" }, headers: {} }, { json: () => undefined });
  assert.deepEqual(ended.sort(), ["chat1", "chat2"]);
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

test("removing an app that holds a package looks the package up as the signed-in person", async () => {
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
  }], [], [{ grant_id: "g", package_id: "gpkg_1" }] as never, [], "2026-01-02T00:00:00Z");
  assert.ok(app);
  const { routes, ctx } = mount([app]);
  const lookedUpAs: string[] = [];
  const revoked: string[] = [];
  ctx.getPackage = async (id, scope) => {
    lookedUpAs.push(scope.personId);
    return { children: [{ grant_id: "g" }], client_id: "app", package_id: id, subject_id: "owner" };
  };
  ctx.endAccess = async (_scope, ids) => {
    revoked.push(...ids.packageIds);
    return { ended_grant_ids: ids.grantIds };
  };
  const handler = routes.get("POST /_ref/app-access/remove")?.[1] as Handler;
  await handler({ body: { client_ids: ["app"], pdpp_disposition: "keep" }, headers: {} }, { json: () => undefined });
  assert.deepEqual(lookedUpAs, ["owner"]);
  assert.deepEqual(revoked, ["gpkg_1"]);
});

test("a package that cannot be looked up stops app removal before any write", async () => {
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
  }], [], [{ grant_id: "g", package_id: "gpkg_1" }] as never, [], "2026-01-02T00:00:00Z");
  assert.ok(app);
  const { routes, ctx } = mount([app]);
  let writes = 0;
  ctx.getPackage = async () => {
    throw new Error("package lookup failed");
  };
  ctx.endAccess = async () => {
    writes += 1;
    return { ended_grant_ids: [] };
  };
  const handler = routes.get("POST /_ref/app-access/remove")?.[1] as Handler;
  await assert.rejects(handler({ body: { client_ids: ["app"], pdpp_disposition: "keep" }, headers: {} }, { json: () => undefined }), /package lookup failed/);
  assert.equal(writes, 0);
});

test("a failed removal reports the failure and an audit-write failure after the commit does not", async () => {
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
  const handler = (routes: Map<string, unknown[]>) => routes.get("POST /_ref/app-access/remove")?.[1] as Handler;
  const failing = mount([app]);
  failing.ctx.endAccess = async () => {
    throw new Error("transaction rolled back");
  };
  await assert.rejects(
    handler(failing.routes)({ body: { client_ids: ["app"], pdpp_disposition: "keep" }, headers: {} }, { json: () => undefined }),
    /transaction rolled back/,
  );
  const ended = mount([app]);
  const warned: string[] = [];
  ended.ctx.warn = (_error, message) => warned.push(message);
  ended.ctx.endAccess = async () => ({ ended_grant_ids: ["g"], event_failures: [new Error("spine down")] });
  let answer: unknown;
  await handler(ended.routes)({ body: { client_ids: ["app"], pdpp_disposition: "keep" }, headers: {} }, { json: (body) => (answer = body) });
  assert.equal((answer as { failed_count: number }).failed_count, 0);
  assert.equal((answer as { ended_count: number }).ended_count, 1);
  assert.equal(warned.length, 1);
});

test("the removal receipt lists what the store ended, including a grant that joined the app's package after the request was read", async () => {
  const [app] = projectAppAccess([{
    grant_id: "early",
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
  const { routes, ctx } = mount([app]);
  const hooked: string[] = [];
  ctx.endAccess = async (_scope, ids) => {
    assert.deepEqual(ids.grantIds, ["early"], "the request was read before the late grant joined");
    return { ended_grant_ids: ["early", "late"] };
  };
  ctx.applyRevokeSideEffects = async (id) => {
    hooked.push(id);
  };
  const handler = routes.get("POST /_ref/app-access/remove")?.[1] as Handler;
  let answer: unknown;
  await handler({ body: { client_ids: ["app"], pdpp_disposition: "keep" }, headers: {} }, { json: (body) => (answer = body) });
  assert.deepEqual((answer as { ended_grant_ids: string[] }).ended_grant_ids, ["early", "late"]);
  assert.equal((answer as { ended_count: number }).ended_count, 2);
  assert.deepEqual(hooked, ["early", "late"], "the revoke hook runs for the late grant too");
});

test("a failing revoke hook is logged by grant id and error class and does not change the receipt", async () => {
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
  const { routes, ctx } = mount([app]);
  const warned: { error: unknown; message: string }[] = [];
  ctx.warn = (error, message) => warned.push({ error, message });
  ctx.endAccess = async () => ({ ended_grant_ids: ["g"] });
  ctx.applyRevokeSideEffects = async () => {
    throw new TypeError("secret-token-abc leaked in a message");
  };
  const handler = routes.get("POST /_ref/app-access/remove")?.[1] as Handler;
  let answer: unknown;
  await handler({ body: { client_ids: ["app"], pdpp_disposition: "keep" }, headers: {} }, { json: (body) => (answer = body) });
  assert.equal((answer as { ended_count: number }).ended_count, 1);
  assert.deepEqual((answer as { ended_grant_ids: string[] }).ended_grant_ids, ["g"]);
  assert.equal(warned.length, 1);
  assert.deepEqual(warned[0]?.error, { error_class: "TypeError", grant_id: "g" });
  assert.ok(!JSON.stringify(warned).includes("secret-token-abc"), "the error's message is not logged");
});
