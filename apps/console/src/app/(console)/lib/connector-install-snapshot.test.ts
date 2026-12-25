// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { mock } from "node:test";
import { createDedupeFetch } from "next/dist/server/lib/dedupe-fetch";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { WithConfirmedOwnerAccount } from "../components/confirmed-owner-account.tsx";
import { buildAddSourceList } from "../sources/add/add-source-list-model.ts";
import { AddSourceList } from "../sources/add/add-source-list.tsx";
import { EarlyFeaturesProvider } from "./early-features-context.tsx";
import { appleHealth, claudeCode } from "../sources/add/add-flow-fixtures.ts";

(globalThis as typeof globalThis & { React: typeof React }).React = React;
import { connectorInstallCatalogFixture, connectorInstallStatusFixture } from "./connector-install-fixtures.ts";

let catalogPayload: unknown = connectorInstallCatalogFixture;
let statusPayload: unknown = connectorInstallStatusFixture;
/** HTTP status the fake server answers for a route suffix; unlisted routes answer 200. */
let failingRoutes: Record<string, number> = {};
let failureBody = "not served";
/** Milliseconds the fake server waits before answering a route suffix. */
let routeDelays: Record<string, number> = {};
let catalogFetch: ((path: string) => Promise<Response>) | undefined;
let statusFetch: (() => Promise<Response>) | undefined;
let responseFixtures: Readonly<Record<string, unknown>> = {};

/** Headers each request carried, newest last, as `path -> headers`. */
const sentHeaders: Array<{ path: string; headers: Record<string, string> }> = [];

mock.module("server-only", { namedExports: {} });
mock.module("next/headers", {
  namedExports: { cookies: async () => ({ get: (name: string) => (name === "pdpp_owner_csrf" ? { value: "csrf-token" } : undefined) }) },
});
mock.module("./verify-session.ts", { namedExports: { verifyDashboardSession: async () => undefined } });
mock.module("./owner-token.ts", {
  namedExports: {
    referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init),
    getOwnerToken: async () => "token",
    getOwnerSessionCookieHeader: async () => "pdpp_owner_session=session-value",
    getAsInternalUrl: () => "http://authorization.invalid",
    withOwnerSessionCookie: async (init: RequestInit) => init,
    getRsInternalUrl: () => "http://reference.invalid",
    ReferenceServerUnreachableError: class extends Error {},
    ResourceServerHttpError: class extends Error {
      constructor(
        readonly path: string,
        readonly status: number,
        readonly body: string
      ) {
        super(`RS ${path} failed (${status}): ${body}`);
      }
    },
  },
});
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const path = String(url);
  if (catalogFetch && path.includes("/connector-install/catalog")) { return await catalogFetch(path); }
  sentHeaders.push({ headers: Object.fromEntries(new Headers(init?.headers).entries()), path });
  if (statusFetch && path.endsWith("/connector-install/status")) return statusFetch();
  const delay = Object.entries(routeDelays).find(([suffix]) => path.endsWith(suffix));
  if (delay) {
    await new Promise((resolve) => setTimeout(resolve, delay[1]));
  }
  const failing = Object.entries(failingRoutes).find(([suffix]) => path.endsWith(suffix));
  if (failing) {
    return new Response(failureBody, { status: failing[1] });
  }
  // The server's sessions answer always names the caller's role; the admin's, here.
  if (path.endsWith("/owner/sessions")) {
    return Response.json({ object: "owner_sessions", sessions: [], bearers: [], isAdmin: true });
  }
  const fixture = Object.entries(responseFixtures).find(([suffix]) => path.split("?", 1)[0]?.endsWith(suffix))?.[1];
  if (fixture !== undefined) return Response.json(fixture);
  const body = path.endsWith("/status")
    ? statusPayload
    : path.endsWith("/catalog")
      ? catalogPayload
      : { data: [], object: "connector_install_local_sources" };
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" }, status: 200 });
}) as typeof fetch;
const client = import("./connector-install-client.ts");

/** Fetch as one page render gets it: Next answers a repeated GET with the first response. React keeps that list per render. */
async function inOnePage(run: () => Promise<void>): Promise<void> {
  const react = createRequire(import.meta.url)("react") as { cache: unknown };
  const { cache } = react;
  const original = globalThis.fetch;
  react.cache = <T>(create: (key: string) => T) => {
    const kept = new Map<string, T>();
    return (key: string) => kept.get(key) ?? kept.set(key, create(key)).get(key);
  };
  try {
    globalThis.fetch = createDedupeFetch(original) as typeof fetch;
    await run();
  } finally {
    globalThis.fetch = original;
    react.cache = cache;
  }
}

const CATALOG_ROWS = connectorInstallCatalogFixture.data;
const STATUS_ROWS = connectorInstallStatusFixture.data;

test("Add data can read the catalog before deferred status succeeds or fails", async () => {
  const { startConnectorInstallCatalogAndStatus } = await client;
  for (const statusResponse of [Response.json(connectorInstallStatusFixture), new Response("unavailable", { status: 503 })]) {
    const held = Promise.withResolvers<Response>();
    const statusStarted = Promise.withResolvers<void>();
    const pending = Symbol("still waiting for catalog");
    statusFetch = () => {
      statusStarted.resolve();
      return held.promise;
    };
    catalogPayload = connectorInstallCatalogFixture;
    sentHeaders.length = 0;
    const reads = startConnectorInstallCatalogAndStatus();
    try {
      const started = await Promise.race([statusStarted.promise.then(() => true), new Promise<boolean>((resolve) => setImmediate(resolve, false))]);
      assert.equal(started, true, "status began without waiting for the catalog");
      const catalog = await Promise.race([reads.catalog, new Promise<typeof pending>((resolve) => setImmediate(resolve, pending))]);
      assert.ok(catalog !== pending && catalog, "catalog finishes without releasing the status read");
      assert.deepEqual(catalog.catalog.map((row) => row.connector_id), CATALOG_ROWS.map((row) => row.connector_id));
      assert.ok(!("status" in catalog), "a catalog does not assert an installed state");
      assert.deepEqual(sentHeaders.map(({ path }) => path.split("/").at(-1)).sort(), ["catalog", "status"]);
      held.resolve(statusResponse);
      const status = await reads.status;
      if (statusResponse.ok) assert.deepEqual(status?.map((row) => row.connector_id), STATUS_ROWS.map((row) => row.connector_id));
      else assert.equal(status, null, "failed status stays unknown, not an empty list");
    } finally {
      held.resolve(statusResponse);
      await Promise.allSettled([reads.catalog, reads.status]);
      statusFetch = undefined;
    }
  }
});

test("install status is refreshed only if it answered before the catalog", { timeout: 5000 }, async () => {
  const { getConnectorInstallSnapshot, startConnectorInstallCatalogAndStatus } = await client;
  for (const progressive of [true, false]) {
    for (const statusFirst of [true, false]) {
      const catalogAnswer = Promise.withResolvers<Response>();
      const statusAnswer = Promise.withResolvers<Response>();
      const statusStarted = Promise.withResolvers<void>();
      let calls = 0;
      catalogFetch = () => catalogAnswer.promise;
      statusFetch = () => {
        calls += 1;
        statusStarted.resolve();
        return calls === 1 ? statusAnswer.promise : Promise.resolve(Response.json(connectorInstallStatusFixture));
      };
      await inOnePage(async () => {
      const reads = progressive ? startConnectorInstallCatalogAndStatus() : null;
      const snapshot = reads ? null : getConnectorInstallSnapshot();
      try {
        await statusStarted.promise;
        if (statusFirst) {
          statusAnswer.resolve(Response.json({ ...connectorInstallStatusFixture, data: [] }));
          await new Promise<void>((resolve) => setImmediate(resolve));
          catalogAnswer.resolve(Response.json(connectorInstallCatalogFixture));
        } else {
          catalogAnswer.resolve(Response.json(connectorInstallCatalogFixture));
          if (reads) await reads.catalog;
          else await new Promise<void>((resolve) => setImmediate(resolve));
          statusAnswer.resolve(Response.json(connectorInstallStatusFixture));
        }
        const status = reads ? await reads.status : (await snapshot)?.status;
        assert.deepEqual(status?.map((row) => row.connector_id), STATUS_ROWS.map((row) => row.connector_id));
        assert.equal(calls, statusFirst ? 2 : 1);
      } finally {
        catalogAnswer.resolve(Response.json(connectorInstallCatalogFixture));
        statusAnswer.resolve(Response.json(connectorInstallStatusFixture));
        await Promise.allSettled(reads ? [reads.catalog, reads.status] : [snapshot]);
        catalogFetch = undefined;
        statusFetch = undefined;
      }
      });
    }
  }
});

test("a failed second status read keeps the first answer", { timeout: 5000 }, async () => {
  const { getConnectorInstallSnapshot, startConnectorInstallCatalogAndStatus } = await client;
  for (const progressive of [true, false]) {
    const held = Promise.withResolvers<Response>();
    const first = Promise.withResolvers<void>();
    let calls = 0;
    catalogFetch = () => held.promise;
    statusFetch = async () => {
      calls += 1;
      if (calls === 1) {
        first.resolve();
        return Response.json(connectorInstallStatusFixture);
      }
      return new Response("unavailable", { status: 503 });
    };
    const reads = progressive ? startConnectorInstallCatalogAndStatus() : null;
    const snapshot = reads ? null : getConnectorInstallSnapshot({ allowUnknownStatus: true });
    try {
      await first.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      held.resolve(Response.json(connectorInstallCatalogFixture));
      const result = await snapshot;
      const status = reads ? await reads.status : result?.status;
      assert.equal(result?.statusUnavailable, undefined);
      assert.deepEqual(status?.map((row) => row.connector_id), STATUS_ROWS.map((row) => row.connector_id));
      assert.equal(calls, 2);
    } finally {
      held.resolve(Response.json(connectorInstallCatalogFixture));
      await Promise.allSettled(reads ? [reads.catalog, reads.status] : [snapshot]);
      catalogFetch = undefined;
      statusFetch = undefined;
    }
  }
});

test("Add data keeps deterministic status errors distinct from transient or unsupported reads", async () => {
  const { startConnectorInstallCatalogAndStatus } = await client;
  for (const status of [400, 401, 403, 409, 408, 429, 404, 405, 501]) {
    statusFetch = async () => new Response("unavailable", { status });
    try {
      const reads = startConnectorInstallCatalogAndStatus();
      const outcome = status === 400 || status === 401 || status === 403 || status === 409
        ? assert.rejects(reads.status, (error: unknown) => (error as { status?: number }).status === status)
        : reads.status.then((result) => assert.equal(result, null, `HTTP ${status} remains unknown`));
      assert.ok(await reads.catalog);
      await outcome;
    } finally {
      statusFetch = undefined;
    }
  }
});

test("a malformed status entry fails the snapshot instead of rendering its package as not installed", async () => {
  const { getConnectorInstallSnapshot, listConnectorInstallStatus } = await client;
  const [first] = STATUS_ROWS;
  assert.ok(first);
  catalogPayload = connectorInstallCatalogFixture;
  const malformed = { ...first, activated_at: "" };
  statusPayload = { ...connectorInstallStatusFixture, data: Array.from({ length: 1234 }, () => malformed) };
  await assert.rejects(getConnectorInstallSnapshot({ includeLocalSources: true }), /1,234 malformed entries/);
  await assert.rejects(listConnectorInstallStatus(), /1,234 malformed entries/);
});

test("a malformed catalog entry is skipped and counted without hiding the other packages", async () => {
  const { getConnectorInstallSnapshot } = await client;
  const [first, ...rest] = CATALOG_ROWS;
  assert.ok(first);
  catalogPayload = { ...connectorInstallCatalogFixture, data: [{ ...first, digest: "sha256:not-a-digest" }, ...rest] };
  statusPayload = connectorInstallStatusFixture;
  const snapshot = await getConnectorInstallSnapshot({ includeLocalSources: true });
  assert.ok(snapshot);
  assert.equal(snapshot.catalog.length, rest.length);
  assert.equal(snapshot.skippedEntries, 1);
});

for (const route of ["/catalog", "/status"] as const) {
  for (const status of [404, 405, 501]) {
    test(`an old server that answers ${status} for ${route} yields no snapshot instead of a failure`, async () => {
      const { getConnectorInstallSnapshot } = await client;
      catalogPayload = connectorInstallCatalogFixture;
      statusPayload = connectorInstallStatusFixture;
      failingRoutes = { [route]: status };
      try {
        assert.equal(await getConnectorInstallSnapshot({ includeLocalSources: true }), null);
      } finally {
        failingRoutes = {};
      }
    });
  }
}

for (const status of [404, 405, 501]) {
  test(`a server without developer local sources (${status}) still returns the package facts`, async () => {
    const { getConnectorInstallSnapshot } = await client;
    catalogPayload = connectorInstallCatalogFixture;
    statusPayload = connectorInstallStatusFixture;
    failingRoutes = { "/local-sources": status };
    try {
      const snapshot = await getConnectorInstallSnapshot({ includeLocalSources: true });
      assert.ok(snapshot);
      assert.equal(snapshot.catalog.length, CATALOG_ROWS.length);
      assert.equal(snapshot.status.length, STATUS_ROWS.length);
      assert.deepEqual(snapshot.localSources, []);
    } finally {
      failingRoutes = {};
    }
  });
}

for (const status of [401, 403, 500, 502]) {
  test(`a ${status} from an install route still fails the snapshot`, async () => {
    const { getConnectorInstallSnapshot } = await client;
    failingRoutes = { "/status": status };
    try {
      await assert.rejects(getConnectorInstallSnapshot({ includeLocalSources: true }), (err: unknown) => (err as { status?: number }).status === status);
    } finally {
      failingRoutes = {};
    }
  });
}

// Which failure the page sees must not depend on which route answered first.
const ROUTES = ["/catalog", "/status", "/local-sources"] as const;
for (const unavailableRoute of ["/catalog", "/status"] as const) {
  for (const hardRoute of ROUTES.filter((route) => route !== unavailableRoute)) {
    for (const [first, second] of [
      [unavailableRoute, hardRoute],
      [hardRoute, unavailableRoute],
    ] as const) {
      test(`a 405 from ${unavailableRoute} does not hide a 401 from ${hardRoute} (${first} answers first)`, async () => {
        const { getConnectorInstallSnapshot } = await client;
        catalogPayload = connectorInstallCatalogFixture;
        statusPayload = connectorInstallStatusFixture;
        failingRoutes = { [unavailableRoute]: 405, [hardRoute]: 401 };
        routeDelays = { [second]: 25 };
        try {
          await assert.rejects(getConnectorInstallSnapshot({ includeLocalSources: true }), (err: unknown) => (err as { status?: number }).status === 401);
        } finally {
          failingRoutes = {};
          routeDelays = {};
        }
      });
    }
  }
}

for (const [first, second] of [
  ["/catalog", "/status"],
  ["/status", "/catalog"],
] as const) {
  test(`two unavailable install routes still yield no snapshot (${first} answers first)`, async () => {
    const { getConnectorInstallSnapshot } = await client;
    failingRoutes = { "/catalog": 404, "/status": 501 };
    routeDelays = { [second]: 25 };
    try {
      assert.equal(await getConnectorInstallSnapshot({ includeLocalSources: true }), null);
    } finally {
      failingRoutes = {};
      routeDelays = {};
    }
  });
}

for (const order of ["status first", "catalog first"]) {
  test(`a malformed status entry is not hidden by an unavailable catalog route (${order})`, async () => {
    const { getConnectorInstallSnapshot } = await client;
    const [row] = STATUS_ROWS;
    assert.ok(row);
    statusPayload = { ...connectorInstallStatusFixture, data: [{ ...row, activated_at: "" }] };
    failingRoutes = { "/catalog": 405 };
    routeDelays = order === "status first" ? { "/catalog": 25 } : { "/status": 25 };
    try {
      await assert.rejects(getConnectorInstallSnapshot({ includeLocalSources: true }), /status/i);
    } finally {
      failingRoutes = {};
      routeDelays = {};
      statusPayload = connectorInstallStatusFixture;
    }
  });
}

test("a person who is not an admin reads the package facts without touching the local sources route", async () => {
  const { getConnectorInstallSnapshot } = await client;
  catalogPayload = connectorInstallCatalogFixture;
  statusPayload = connectorInstallStatusFixture;
  failingRoutes = { "/local-sources": 500 };
  try {
    const snapshot = await getConnectorInstallSnapshot({ includeLocalSources: false });
    assert.ok(snapshot);
    assert.equal(snapshot.catalog.length, CATALOG_ROWS.length);
    assert.deepEqual(snapshot.localSources, []);
    await assert.rejects(getConnectorInstallSnapshot({ includeLocalSources: true }), (err: unknown) => (err as { status?: number }).status === 500);
  } finally {
    failingRoutes = {};
  }
});

test("the local sources listing is read with the admin’s session and CSRF pair, never a bearer token; the other reads keep the bearer", async () => {
  const { getConnectorInstallSnapshot } = await client;
  catalogPayload = connectorInstallCatalogFixture;
  statusPayload = connectorInstallStatusFixture;
  sentHeaders.length = 0;
  await getConnectorInstallSnapshot({ includeLocalSources: true });
  const local = sentHeaders.find((sent) => sent.path.endsWith("/local-sources"));
  assert.ok(local, "the local sources listing was read");
  assert.equal(local.headers.authorization, undefined, "no bearer token on the listing");
  assert.match(local.headers.cookie ?? "", /pdpp_owner_session=session-value/);
  assert.equal(local.headers["x-pdpp-csrf"], "csrf-token");
  for (const route of ["/catalog", "/status"]) {
    const sent = sentHeaders.find((entry) => entry.path.endsWith(route));
    assert.equal(sent?.headers.authorization, "Bearer token", `${route} keeps the bearer token`);
    assert.equal(sent?.headers.cookie, undefined, `${route} sends no session cookie`);
  }
});


test("a busy catalog with successful status marks the list not fresh", async () => {
  const { getConnectorInstallSnapshot } = await client;
  statusPayload = connectorInstallStatusFixture;
  catalogPayload = connectorInstallCatalogFixture;
  failureBody = "Another connector catalog refresh is in progress.";
  failingRoutes = { "/catalog": 500 };
  try {
    const snapshot = await getConnectorInstallSnapshot();
    assert.ok(snapshot);
    assert.equal(snapshot.catalogUnavailableReason, "transient_busy");
    assert.deepEqual(snapshot.catalogNotFresh, { fetchedAt: null });
    assert.equal(snapshot.status.length, STATUS_ROWS.length);
  } finally {
    failingRoutes = {};
    failureBody = "not served";
  }
  const fresh = await getConnectorInstallSnapshot();
  assert.equal(fresh?.catalogNotFresh, undefined);
});


test("a busy catalog without saved results keeps known services and shows a failed read", async () => {
  const { getConnectorInstallSnapshot } = await client;
  statusPayload = { ...connectorInstallStatusFixture, data: [] };
  failureBody = "Another connector catalog refresh is in progress.";
  failingRoutes = { "/catalog": 500 };
  try {
    const snapshot = await getConnectorInstallSnapshot();
    assert.ok(snapshot);
    assert.deepEqual(snapshot.status, []);
    const model = buildAddSourceList({
      catalog: [appleHealth, claudeCode],
      existingAccountsUnavailable: false, catalogTransientlyUnavailable: snapshot.catalogUnavailableReason !== undefined,
      existingConnectionIds: {},
      lifecycleFor: () => ({ catalog: null, installed: null }),
    });
    assert.equal(model.rows.length, 2, "services already known to the server survive a busy catalog read");
    // Device sources are an early feature; this test is about a busy catalog, so they are on.
    const html = renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: { refresh: () => undefined } as never },
      createElement(EarlyFeaturesProvider, {
        children: createElement(AddSourceList, { model, query: "" }),
        flags: { chat: false, developmentSources: false, deviceSources: true, claudeDesktop: false },
      }),
    ));
    assert.match(html, /data-testid="add-source-row-claude-code"/);
    assert.match(html, /data-testid="add-source-row-apple-health"/);
    assert.match(html, /data-testid="add-source-load-failed"/);
    assert.match(html, /Couldn’t check whether Apple Health can be added/);
    assert.doesNotMatch(html, /Showing the last available list/);
  } finally {
    failingRoutes = {};
    failureBody = "not served";
  }
});

test("Add Source shows the internet instruction immediately when the registry is unreachable", async (t) => {
  const { default: Page } = await import("../data-sources/add/page.tsx");
  const { CommandPaletteProvider } = await import("../components/command-palette.tsx");
  failingRoutes = { "/catalog?bounded=1": 503 };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const html = renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: { refresh: () => undefined } as never }, createElement(CommandPaletteProvider, null, createElement(WithConfirmedOwnerAccount, null, await Page({ searchParams: Promise.resolve({}) })))));
    assert.ok(html.includes("DataConnect needs the internet to add a data source. Check your connection, then try again."));
    assert.ok(html.includes("Try again"));
  } finally { failingRoutes = {}; }
});

test("repeated loading pages share a ten-second deadline and Try again starts a new one", async (t) => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createConnectorInstallService, createFileConnectorInstallStore, isRegistryUnreachable } = await import(new URL("../../../../../../reference-implementation/server/connector-install/index.ts", import.meta.url).href);
  const { waitForCatalogRead } = await import(new URL("../../../../../../reference-implementation/server/connector-readiness.ts", import.meta.url).href);
  const { default: Page } = await import("../data-sources/add/page.tsx");
  const { CommandPaletteProvider } = await import("../components/command-palette.tsx");
  const dir = mkdtempSync(join(tmpdir(), "catalog-page-deadline-"));
  let starts = 0;
  const service = createConnectorInstallService({ dataDir: dir, store: createFileConnectorInstallStore(dir), registerManifest: async () => undefined, catalogLoader: async () => { starts += 1; return await new Promise(() => undefined); } });
  catalogFetch = async (path) => {
    try {
      const read = service.catalogView({ retainUntilObserved: true, retryToken: new URL(path).searchParams.get("retry") ?? undefined });
      let view: "loading" | { entries: readonly unknown[]; fresh: boolean };
      try { view = await waitForCatalogRead(read); } catch (error) { if (!isRegistryUnreachable(error)) { service.releaseCatalogView(read); } throw error; }
      if (view !== "loading") { service.releaseCatalogView(read); }
      return Response.json(view === "loading" ? { object: "connector_install_catalog", data: [], catalog_loading: true } : { object: "connector_install_catalog", data: view.entries, fresh: view.fresh }, { status: view === "loading" ? 202 : 200 });
    } catch (error) {
      if (!isRegistryUnreachable(error)) { throw error; }
      return new Response("registry_unreachable", { status: 503 });
    }
  };
  const page = () => Page({ searchParams: Promise.resolve({}) });
  const render = (element: React.ReactElement) => renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: { refresh: () => undefined } as never }, createElement(CommandPaletteProvider, null, createElement(WithConfirmedOwnerAccount, null, element))));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const first = page();
    const otherFirst = page();
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(5000);
    assert.ok(render(await first).includes("Checking what can be installed"));
    assert.ok(render(await otherFirst).includes("Checking what can be installed"));
    t.mock.timers.tick(500);
    const second = page();
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(4500);
    const failed = render(await second);
    assert.ok(failed.includes("DataConnect needs the internet to add a data source. Check your connection, then try again."));
    assert.ok(failed.includes("Try again"));
    assert.equal(starts, 1);
    let otherResult: React.ReactElement | undefined;
    const lateOtherTab = page().then(value => { otherResult = value; });
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(otherResult, "a second page must receive the same expired result");
    await lateOtherTab;
    assert.ok(render(otherResult).includes("DataConnect needs the internet to add a data source. Check your connection, then try again."));
    const retry = Page({ searchParams: Promise.resolve({ catalog_retry: "retry-1" }) });
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(5000);
    assert.ok(render(await retry).includes("Checking what can be installed"));
    assert.equal(starts, 2);
    t.mock.timers.tick(500);
    const retrySecond = Page({ searchParams: Promise.resolve({ catalog_retry: "retry-1" }) });
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(4500);
    assert.ok(render(await retrySecond).includes("DataConnect needs the internet to add a data source. Check your connection, then try again."));
  } finally { catalogFetch = undefined; rmSync(dir, { recursive: true, force: true }); }
});

for (const scenario of ["fresh-install", "slow-high-water", "late-poll"] as const) {
  test(`Add Source ends its first wait at ten seconds with ${scenario}`, async (t) => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { createConnectorInstallService, createFileConnectorInstallStore, isRegistryUnreachable } = await import(new URL("../../../../../../reference-implementation/server/connector-install/index.ts", import.meta.url).href);
    const { waitForCatalogRead } = await import(new URL("../../../../../../reference-implementation/server/connector-readiness.ts", import.meta.url).href);
    const { default: Page } = await import("../data-sources/add/page.tsx");
    const { CommandPaletteProvider } = await import("../components/command-palette.tsx");
    const dir = mkdtempSync(join(tmpdir(), "catalog-page-clock-"));
    const fileStore = createFileConnectorInstallStore(dir);
    const store = scenario === "slow-high-water" ? { ...fileStore, getCatalogHighWater: async () => { await new Promise(resolve => setTimeout(resolve, 3000)); return fileStore.getCatalogHighWater(); } } : fileStore;
    const service = createConnectorInstallService({ dataDir: dir, store, registerManifest: async () => undefined, catalogLoader: async () => await new Promise(() => undefined) });
    catalogFetch = async () => {
      try {
        const read = service.catalogView({ retainUntilObserved: true });
        let view: "loading" | { entries: readonly unknown[]; fresh: boolean };
        try { view = await waitForCatalogRead(read); } catch (error) { if (!isRegistryUnreachable(error)) { service.releaseCatalogView(read); } throw error; }
        if (view !== "loading") { service.releaseCatalogView(read); }
        return Response.json(view === "loading" ? { object: "connector_install_catalog", data: [], catalog_loading: true } : { object: "connector_install_catalog", data: view.entries, fresh: view.fresh }, { status: view === "loading" ? 202 : 200 });
      } catch (error) {
        if (!isRegistryUnreachable(error)) { throw error; }
        return new Response("registry_unreachable", { status: 503 });
      }
    };
    const page = () => Page({ searchParams: Promise.resolve({}) });
    const render = (element: React.ReactElement) => renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: { refresh: () => undefined } as never }, createElement(CommandPaletteProvider, null, createElement(WithConfirmedOwnerAccount, null, element))));
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      if (scenario === "fresh-install") {
        // biome-ignore lint/complexity/noVoid: the in-progress install refresh is intentionally never settled.
        void service.resolveManifestFromCatalog("github");
        await new Promise(resolve => setImmediate(resolve));
      }
      const first = page();
      await new Promise(resolve => setImmediate(resolve));
      if (scenario === "slow-high-water") { t.mock.timers.tick(3000); await new Promise(resolve => setImmediate(resolve)); t.mock.timers.tick(2000); } else { t.mock.timers.tick(5000); }
      assert.ok(render(await first).includes("Checking what can be installed"));
      t.mock.timers.tick(scenario === "late-poll" ? 5000 : 500);
      if (scenario === "late-poll") { await new Promise(resolve => setImmediate(resolve)); }
      let second: React.ReactElement | undefined;
      const pending = page().then(value => { second = value; });
      await new Promise(resolve => setImmediate(resolve));
      if (scenario !== "late-poll") { t.mock.timers.tick(4500); }
      await new Promise(resolve => setImmediate(resolve));
      assert.ok(second, "the page must finish at ten seconds from its first wait");
      await pending;
      assert.ok(render(second).includes("DataConnect needs the internet to add a data source. Check your connection, then try again."));
    } finally { catalogFetch = undefined; rmSync(dir, { recursive: true, force: true }); }
  });
}

function addDataStatusFixtures() {
  const registeredTemplate = {
    connector_id: "known-files",
    connector_key: "known-files",
    connector_modality: "api_network",
    display_name: "Known Files",
    public_listing: { tier: "supported" },
    registration_status: "registered",
    setup_plan: {
      catalog_disposition: "manual_upload_connect",
      deployment_readiness: { blockers: [], guidance: null, state: "ready" },
      next_step_kind: "provide_import_file",
      owner_actionable: true,
      setup_modality: "manual_or_upload",
      support_state: "supported",
    },
    supported_actions: [{ family: "initiate_connection", method: "POST", status: "supported", url: "/v1/owner/connectors/known-files/connections" }],
  };
  const packageOnly = {
    ...CATALOG_ROWS[1],
    bindings: { browser: { available: true } },
    catalog_connector_id: "https://example.invalid/connectors/published-browser",
    connector_id: "published-browser",
    connector_key: "published-browser",
    display_name: "Published Browser",
    setup_modality: "browser_bound",
  };
  return {
    "/v1/owner/connector-install/catalog": { data: [packageOnly], fresh: true, object: "connector_install_catalog" },
    "/v1/owner/connector-templates": { data: [registeredTemplate] },
  };
}

test("Add data renders the catalog while package status is pending without reporting a failure", async () => {
  const { default: Page } = await import("../data-sources/add/page.tsx");
  const { CommandPaletteProvider } = await import("../components/command-palette.tsx");
  const held = Promise.withResolvers<Response>();
  const waiting = Symbol("page still waiting for status");
  const statusStarted = Promise.withResolvers<void>();
  responseFixtures = addDataStatusFixtures();
  statusFetch = () => {
    statusStarted.resolve();
    return held.promise;
  };
  const page = Page({ searchParams: Promise.resolve({}) });
  try {
    const started = await Promise.race([statusStarted.promise.then(() => true), new Promise<boolean>((resolve) => setImmediate(resolve, false))]);
    assert.equal(started, true, "the page started its status read");
    const view = await Promise.race([page, new Promise<typeof waiting>((resolve) => setImmediate(resolve, waiting))]);
    assert.ok(view !== waiting, "the page renders before the status read is released");
    const html = renderToStaticMarkup(createElement(
      AppRouterContext.Provider,
      { value: { refresh: () => undefined } as never },
      createElement(CommandPaletteProvider, null, createElement(WithConfirmedOwnerAccount, null, view)),
    ));
    assert.match(html, /Checking what can be installed/);
    assert.match(html, /data-testid="add-source-row-published-browser"/);
    assert.match(html, /href="\/data-sources\/add\/known-files"/);
    assert.doesNotMatch(html, /Couldn’t check whether Published Browser|Check again|Not installed|href="\/data-sources\/add\/published-browser"/);
  } finally {
    held.resolve(new Response("unavailable", { status: 503 }));
    await Promise.allSettled([page]);
    statusFetch = undefined;
    responseFixtures = {};
  }
});

test("Add data keeps independent sources when install status fails and never offers an unverified install", async () => {
  const { default: Page } = await import("../data-sources/add/page.tsx");
  const { default: ConnectPage } = await import("../data-sources/add/[connector]/page.tsx");
  const { CommandPaletteProvider } = await import("../components/command-palette.tsx");
  const render = (element: React.ReactElement) => renderToStaticMarkup(createElement(
    AppRouterContext.Provider,
    { value: { refresh: () => undefined } as never },
    createElement(CommandPaletteProvider, null, createElement(WithConfirmedOwnerAccount, null, element)),
  ));
  responseFixtures = addDataStatusFixtures();
  failingRoutes = { "/status": 503 };
  sentHeaders.length = 0;
  try {
    const html = render(await Page({ searchParams: Promise.resolve({}) }));
    assert.match(html, /data-testid="add-source-row-known-files"/);
    assert.match(html, /href="\/data-sources\/add\/known-files"/);
    assert.match(html, /data-testid="add-source-row-published-browser"/);
    assert.match(html, /Couldn’t check whether Published Browser can be added/);
    assert.doesNotMatch(html, /add-source-load-failed|Not installed|href="\/data-sources\/add\/published-browser"/);
    const direct = render(await ConnectPage({ params: Promise.resolve({ connector: "published-browser" }) }));
    assert.match(direct, /Couldn’t check whether Published Browser can be added/);
    assert.match(direct, /Check again/);
    assert.doesNotMatch(direct, /Not installed|Get Published Browser ready/);
    assert.ok(sentHeaders.some(({ path }) => path.endsWith("/status")), "the real status read was attempted");
    assert.ok(!sentHeaders.some(({ path }) => path.endsWith("/local-sources")), "Add data did not broaden the read");
  } finally {
    failingRoutes = {};
    responseFixtures = {};
  }
});
