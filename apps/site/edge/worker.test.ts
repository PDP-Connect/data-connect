// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { FetchFn } from "./registry.ts";
import { createSite, type Env, type ExecutionContext, type SiteCache } from "./worker.ts";

const DIGEST = `sha256:${"a".repeat(64)}`;
const BLOB = {
  catalog_version: "1.0",
  connectors: [{ connector_key: "apple-health", display_name: "Apple Health", tier: "preview" }],
  generated_at: "2026-12-09T00:00:00.000Z",
  source_commit: "live",
};

/** The registry: token, manifest, blob. `down` makes every request fail. */
function registry(down = false): { fetch: FetchFn; calls: string[] } {
  const calls: string[] = [];
  const fetch: FetchFn = async (url) => {
    calls.push(url);
    if (down) return new Response("no", { status: 503 });
    if (url.includes("/token?")) return Response.json({ token: "t" });
    if (url.includes("/manifests/latest")) return Response.json({ layers: [{ digest: DIGEST }] });
    if (url.endsWith(`/blobs/${DIGEST}`)) return Response.json(BLOB);
    return new Response("missing", { status: 404 });
  };
  return { calls, fetch };
}

function memoryCache(): SiteCache & { stored: Map<string, Response> } {
  const stored = new Map<string, Response>();
  return {
    async match(request) {
      return stored.get(request.url)?.clone();
    },
    async put(request, response) {
      stored.set(request.url, response);
    },
    stored,
  };
}

function context(): ExecutionContext & { waiting: Promise<unknown>[] } {
  const waiting: Promise<unknown>[] = [];
  return { waitUntil: (promise) => void waiting.push(promise), waiting };
}

const assets: Env["ASSETS"] = {
  fetch: async (request) =>
    new URL(request.url).pathname === "/catalog.json" ? Response.json({ connectors: [], generated_at: "built", source_commit: "built" }) : new Response("<html>page</html>"),
};

const basic = (user: string, pass: string) => ({ Authorization: `Basic ${btoa(`${user}:${pass}`)}` });
const gated: Env = { ASSETS: assets, SITE_GATE: "password", SITE_PASSWORD: "open sesame" };

test("the gate refuses no password and a wrong one, and asks for Basic auth", async () => {
  const site = createSite({ cache: memoryCache, fetch: registry().fetch });
  for (const headers of [{}, basic("anyone", "wrong"), { Authorization: "Bearer open sesame" }]) {
    const response = await site.fetch(new Request("https://dataconnectapp.com/", { headers }), gated, context());
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("WWW-Authenticate"), 'Basic realm="DataConnect preview"');
    assert.equal(response.headers.get("X-Robots-Tag"), "noindex");
  }
});

test("the right password, with any user name, opens the page and the catalog", async () => {
  const site = createSite({ cache: memoryCache, fetch: registry().fetch });
  const page = await site.fetch(new Request("https://dataconnectapp.com/", { headers: basic("", "open sesame") }), gated, context());
  assert.equal(page.status, 200);
  assert.equal(await page.text(), "<html>page</html>");
  assert.equal(page.headers.get("X-Robots-Tag"), "noindex");
  const catalog = await site.fetch(new Request("https://dataconnectapp.com/catalog.json", { headers: basic("tim", "open sesame") }), gated, context());
  assert.equal(catalog.status, 200);
  assert.equal(catalog.headers.get("x-catalog-source"), "live");
});

test("a password gate with no password set is closed, never open", async () => {
  const site = createSite({ cache: memoryCache, fetch: registry().fetch });
  const response = await site.fetch(new Request("https://dataconnectapp.com/", { headers: basic("", "") }), { ASSETS: assets, SITE_GATE: "password" }, context());
  assert.equal(response.status, 503);
  const unknown = await site.fetch(new Request("https://dataconnectapp.com/"), { ASSETS: assets, SITE_GATE: "maybe", SITE_PASSWORD: "x" }, context());
  assert.equal(unknown.status, 503);
  const unset = await site.fetch(new Request("https://dataconnectapp.com/"), { ASSETS: assets }, context());
  assert.equal(unset.status, 503);
});

test("an open site needs no password and is not marked noindex", async () => {
  const site = createSite({ cache: memoryCache, fetch: registry().fetch });
  const response = await site.fetch(new Request("https://dataconnectapp.com/"), { ASSETS: assets, SITE_GATE: "open" }, context());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("X-Robots-Tag"), null);
});

test("the live catalog is trimmed, marked live, cached for five minutes, and served from the cache after", async () => {
  const cache = memoryCache();
  const upstream = registry();
  const site = createSite({ cache: () => cache, fetch: upstream.fetch });
  const ctx = context();
  const open: Env = { ASSETS: assets, SITE_GATE: "open" };
  const first = await site.fetch(new Request("https://dataconnectapp.com/catalog.json"), open, ctx);
  assert.equal(first.headers.get("x-catalog-source"), "live");
  assert.equal(first.headers.get("Cache-Control"), "public, max-age=300");
  assert.deepEqual(await first.json(), {
    connectors: [{ key: "apple_health", name: "Apple Health", tier: "preview" }],
    generated_at: "2026-12-09T00:00:00.000Z",
    source_commit: "live",
  });
  await Promise.all(ctx.waiting);
  assert.equal(cache.stored.size, 1);
  assert.equal(upstream.calls.length, 3);
  const second = await site.fetch(new Request("https://dataconnectapp.com/catalog.json?x=1"), open, context());
  assert.equal(second.headers.get("x-catalog-source"), "live");
  assert.equal(upstream.calls.length, 3);
});

test("when the registry fails, the built catalog answers and says so", async () => {
  const cache = memoryCache();
  const site = createSite({ cache: () => cache, fetch: registry(true).fetch });
  const ctx = context();
  const response = await site.fetch(new Request("https://dataconnectapp.com/catalog.json"), { ASSETS: assets, SITE_GATE: "open" }, ctx);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-catalog-source"), "built");
  assert.equal((await response.json()).source_commit, "built");
  assert.equal(ctx.waiting.length, 0);
  assert.equal(cache.stored.size, 0);
});
