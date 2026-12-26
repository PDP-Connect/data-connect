// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { FetchFn } from "./registry.ts";
import { PREVIEW_MARKER_KIND, PREVIEW_MARKER_PATH, PREVIEW_REFUSAL } from "../src/app/catalog-source.ts";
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
    connectors: [{ key: "apple_health", name: "Apple Health", setup: "account", tier: "preview" }],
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

test('under SITE_GATE "password" every answer is private and uncached, and the catalog is neither read from nor put into the edge cache', async () => {
  const cache = memoryCache();
  const upstream = registry();
  const site = createSite({ cache: () => cache, fetch: upstream.fetch });
  const ctx = context();
  const page = await site.fetch(at("/", basic("", "open sesame")), gated, ctx);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("Cache-Control"), "private, no-store");
  const denied = await site.fetch(at("/"), gated, ctx);
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get("Cache-Control"), "private, no-store");
  const first = await site.fetch(at("/catalog.json", basic("", "open sesame")), gated, ctx);
  assert.equal(first.headers.get("x-catalog-source"), "live");
  assert.equal(first.headers.get("Cache-Control"), "private, no-store");
  await Promise.all(ctx.waiting);
  assert.equal(cache.stored.size, 0, "nothing was put into the cache while gated");
  // An entry an open deployment left in the shared cache is not handed to a gated visitor, and the registry is asked each time.
  cache.stored.set("https://dataconnectapp.com/catalog.json", Response.json({ connectors: [], generated_at: "x", source_commit: "from-an-open-deployment" }));
  const second = await site.fetch(at("/catalog.json", basic("", "open sesame")), gated, context());
  assert.equal((await second.json()).source_commit, "live");
  assert.equal(second.headers.get("Cache-Control"), "private, no-store");
  assert.equal(upstream.calls.length, 6, "two catalog requests, three registry calls each");
});

test('under "open" and "open-preview" the page and the catalog keep their caching: five minutes, put into the edge cache, served from it after', async () => {
  for (const gate of ["open", "open-preview"]) {
    const cache = memoryCache();
    const upstream = registry();
    const site = createSite({ cache: () => cache, fetch: upstream.fetch });
    const ctx = context();
    const env: Env = { ASSETS: assets, SITE_GATE: gate };
    const page = await site.fetch(at("/"), env, ctx);
    assert.equal(page.headers.get("Cache-Control"), null, gate);
    const first = await site.fetch(at("/catalog.json"), env, ctx);
    assert.equal(first.headers.get("Cache-Control"), "public, max-age=300", gate);
    await Promise.all(ctx.waiting);
    assert.equal(cache.stored.size, 1, gate);
    await site.fetch(at("/catalog.json"), env, context());
    assert.equal(upstream.calls.length, 3, `${gate}: the second answer came from the cache`);
  }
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

// A preview build: its export carries the marker (scripts/mark-pinned-build.ts), and its catalog.json is the pinned copy.
const PINNED_CATALOG = { connectors: [{ key: "gmail", name: "Gmail", setup: "account", tier: "supported" }], generated_at: "2026-12-14T00:00:00.000Z", source_commit: "pinned" };
const preview = (): Env["ASSETS"] => ({
  fetch: async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === PREVIEW_MARKER_PATH) return Response.json({ catalog_commit: "c0ffee", kind: PREVIEW_MARKER_KIND });
    if (pathname === "/catalog.json") return Response.json(PINNED_CATALOG);
    if (pathname === NO_SUCH_PAGE) return new Response("<html>404 page</html>", { status: 404 });
    return new Response("<html>preview page</html>");
  },
});
// The marker's own address is not among them: it answers the 404 page under every gate value (its own test below).
const ADDRESSES = ["/", "/index.html", "/_next/static/chunks/app.js", "/shots/today-light.webp", "/catalog.json"];
const NO_SUCH_PAGE = "/this-page-does-not-exist";
const at = (path: string, headers: Record<string, string> = {}) => new Request(`https://dataconnectapp.com${path}`, { headers });

test("a preview build without the password gate answers 503 at every address, serving no page, no asset and no catalog", async () => {
  const upstream = registry();
  const site = createSite({ cache: memoryCache, fetch: upstream.fetch });
  const ungated: Env[] = [
    { ASSETS: preview(), SITE_GATE: "open" },
    { ASSETS: preview(), SITE_GATE: "password" },
    { ASSETS: preview(), SITE_GATE: "password", SITE_PASSWORD: "" },
    { ASSETS: preview(), SITE_GATE: "maybe", SITE_PASSWORD: "open sesame" },
    { ASSETS: preview() },
  ];
  for (const env of ungated) {
    for (const path of ADDRESSES) {
      // A password does not help: the gate is what is missing.
      for (const headers of [{}, basic("tim", "open sesame")]) {
        const response = await site.fetch(at(path, headers), env, context());
        assert.equal(response.status, 503, `${env.SITE_GATE ?? "unset"} ${path}`);
        assert.equal(await response.text(), PREVIEW_REFUSAL);
        assert.equal(response.headers.get("X-Robots-Tag"), "noindex");
        assert.match(response.headers.get("Cache-Control") ?? "", /no-store/);
      }
    }
  }
  assert.equal(upstream.calls.length, 0, "the registry is never asked");
  assert.match(PREVIEW_REFUSAL, /only behind the password gate, or when SITE_GATE is "open-preview"/);
});

test("a preview build behind the password gate serves normally: the page, and /catalog.json from the pinned copy, never the registry", async () => {
  const upstream = registry();
  const cache = memoryCache();
  const site = createSite({ cache: () => cache, fetch: upstream.fetch });
  const env: Env = { ASSETS: preview(), SITE_GATE: "password", SITE_PASSWORD: "open sesame" };
  const refused = await site.fetch(at("/"), env, context());
  assert.equal(refused.status, 401);
  const page = await site.fetch(at("/", basic("", "open sesame")), env, context());
  assert.equal(page.status, 200);
  assert.equal(await page.text(), "<html>preview page</html>");
  assert.equal(page.headers.get("X-Robots-Tag"), "noindex");
  const ctx = context();
  const catalog = await site.fetch(at("/catalog.json", basic("", "open sesame")), env, ctx);
  assert.equal(catalog.status, 200);
  assert.equal(catalog.headers.get("x-catalog-source"), "pinned");
  assert.deepEqual(await catalog.json(), PINNED_CATALOG);
  assert.equal(upstream.calls.length, 0);
  assert.equal(ctx.waiting.length, 0);
  assert.equal(cache.stored.size, 0);
});

// The marker is for the Worker's own reading (through the assets binding); a request for its address is the site's 404 page under every gate value.
const ORDINARY_WITH_404: Env["ASSETS"] = { fetch: async (request) => (new URL(request.url).pathname === NO_SUCH_PAGE ? new Response("<html>404 page</html>", { status: 404 }) : assets.fetch(request)) };
const GATES: { readonly name: string; readonly gate: Pick<Env, "SITE_GATE" | "SITE_PASSWORD">; readonly headers: Record<string, string>; readonly gated: boolean }[] = [
  { gate: { SITE_GATE: "password", SITE_PASSWORD: "open sesame" }, gated: true, headers: basic("", "open sesame"), name: "password, with the password" },
  { gate: { SITE_GATE: "password", SITE_PASSWORD: "open sesame" }, gated: true, headers: {}, name: "password, without it" },
  { gate: { SITE_GATE: "open" }, gated: false, headers: {}, name: "open" },
  { gate: { SITE_GATE: "open-preview" }, gated: false, headers: {}, name: "open-preview" },
  { gate: { SITE_GATE: "password" }, gated: true, headers: {}, name: "password, no secret set" },
  { gate: { SITE_GATE: "maybe" }, gated: true, headers: {}, name: "an unknown value" },
  { gate: {}, gated: true, headers: {}, name: "unset" },
];
for (const { gate, gated: isGated, headers, name } of GATES) {
  test(`the marker's address is the 404 page, never the marker, with gate: ${name}`, async () => {
    for (const [what, binding] of [["a pinned build", preview()], ["an ordinary build", ORDINARY_WITH_404]] as const) {
      const site = createSite({ cache: memoryCache, fetch: registry().fetch });
      for (const path of [PREVIEW_MARKER_PATH, `${PREVIEW_MARKER_PATH}?x=1`, "/Preview-Build.json", "/%70review-build.json", "//preview-build.json", `${PREVIEW_MARKER_PATH}/`]) {
        for (const method of ["GET", "HEAD", "POST"]) {
          const response = await site.fetch(new Request(`https://dataconnectapp.com${path}`, { headers, method }), { ASSETS: binding, ...gate }, context());
          assert.equal(response.status, 404, `${what} ${method} ${path}`);
          const text = await response.text();
          assert.equal(text, method === "HEAD" ? "" : "<html>404 page</html>", `${what} ${method} ${path}`);
          assert.equal(text.includes(PREVIEW_MARKER_KIND), false);
          assert.equal(response.headers.get("X-Robots-Tag"), isGated ? "noindex" : null, `${what} ${path}`);
          if (isGated) assert.equal(response.headers.get("Cache-Control"), "private, no-store");
        }
      }
    }
  });
}

test("hiding the marker does not change what is decided from it: a pinned build is still refused under \"open\" and served under \"open-preview\" and the password", async () => {
  const site = createSite({ cache: memoryCache, fetch: registry().fetch });
  assert.equal((await site.fetch(at("/"), { ASSETS: preview(), SITE_GATE: "open" }, context())).status, 503);
  assert.equal((await site.fetch(at("/"), { ASSETS: preview(), SITE_GATE: "open-preview" }, context())).status, 200);
  assert.equal((await site.fetch(at("/", basic("", "open sesame")), { ...gated, ASSETS: preview() }, context())).status, 200);
  // The catalog answer of a pinned build is untouched, header included.
  const catalog = await site.fetch(at("/catalog.json"), { ASSETS: preview(), SITE_GATE: "open-preview" }, context());
  assert.equal(catalog.headers.get("x-catalog-source"), "pinned");
});

test("an ordinary build is unaffected: open or gated, it behaves as before, and nothing at the marker's address makes it a preview", async () => {
  // The ordinary assets answer every other address with a page, the marker's address included, and a page is not the marker.
  const withMarkerAnswer = (answer: () => Response): Env["ASSETS"] => ({ fetch: async (request) => (new URL(request.url).pathname === PREVIEW_MARKER_PATH ? answer() : assets.fetch(request)) });
  for (const lookalike of [
    assets,
    withMarkerAnswer(() => Response.json({ kind: "something else" })),
    withMarkerAnswer(() => new Response("{not json", { status: 200 })),
    withMarkerAnswer(() => new Response("nope", { status: 404 })),
    withMarkerAnswer(() => Response.json({ kind: PREVIEW_MARKER_KIND }, { status: 500 })),
  ]) {
    const site = createSite({ cache: memoryCache, fetch: registry().fetch });
    const open = await site.fetch(at("/"), { ASSETS: lookalike, SITE_GATE: "open" }, context());
    assert.equal(open.status, 200);
    assert.equal(open.headers.get("X-Robots-Tag"), null);
    const live = await site.fetch(at("/catalog.json"), { ASSETS: lookalike, SITE_GATE: "open" }, context());
    assert.equal(live.headers.get("x-catalog-source"), "live");
    const gatedPage = await site.fetch(at("/", basic("", "open sesame")), { ASSETS: lookalike, SITE_GATE: "password", SITE_PASSWORD: "open sesame" }, context());
    assert.equal(gatedPage.status, 200);
    const gatedCatalog = await site.fetch(at("/catalog.json", basic("", "open sesame")), { ASSETS: lookalike, SITE_GATE: "password", SITE_PASSWORD: "open sesame" }, context());
    assert.equal(gatedCatalog.headers.get("x-catalog-source"), "live");
    // A password gate that is not set up still says what it said before, not the preview refusal.
    const unset = await site.fetch(at("/"), { ASSETS: lookalike, SITE_GATE: "password" }, context());
    assert.equal(unset.status, 503);
    assert.equal(await unset.text(), "This site is not configured.");
  }
});

test("a marker read that answers neither 200 nor 404 is not remembered: the next request asks again and finds the preview build", async () => {
  const site = createSite({ cache: memoryCache, fetch: registry().fetch });
  let markerReads = 0;
  const flaky: Env["ASSETS"] = {
    fetch: async (request) => {
      if (new URL(request.url).pathname === PREVIEW_MARKER_PATH && (markerReads += 1) === 1) return new Response("busy", { status: 500 });
      return preview().fetch(request);
    },
  };
  const env: Env = { ASSETS: flaky, SITE_GATE: "open" };
  await site.fetch(at("/"), env, context());
  const after = await site.fetch(at("/"), env, context());
  assert.equal(after.status, 503);
  assert.equal(await after.text(), PREVIEW_REFUSAL);
  assert.equal(markerReads, 2);
});

test("nothing in a request can make an ordinary build a preview build, or a preview build an ordinary one", async () => {
  const site = createSite({ cache: memoryCache, fetch: registry().fetch });
  const forged = { "x-preview-build": "1", "x-catalog-source": "pinned", Cookie: `kind=${PREVIEW_MARKER_KIND}` };
  const ordinary = await site.fetch(at(`/?kind=${PREVIEW_MARKER_KIND}`, forged), { ASSETS: assets, SITE_GATE: "open" }, context());
  assert.equal(ordinary.status, 200);
  const hidden = await site.fetch(at("/", forged), { ASSETS: preview(), SITE_GATE: "open" }, context());
  assert.equal(hidden.status, 503);
});

test("when the assets cannot be read, a site without the password gate stays closed rather than open", async () => {
  const site = createSite({ cache: memoryCache, fetch: registry().fetch });
  const broken: Env["ASSETS"] = { fetch: async () => Promise.reject(new Error("assets down")) };
  const response = await site.fetch(at("/"), { ASSETS: broken, SITE_GATE: "open" }, context());
  assert.equal(response.status, 503);
  assert.equal(await response.text(), PREVIEW_REFUSAL);
});

// "open-preview": the public site that shows the next release's services before that release is out. No password, no noindex, and it serves a preview build.
test('SITE_GATE "open-preview" serves a preview build to everyone: no password asked, no noindex, the pinned catalog, never the registry', async () => {
  const upstream = registry();
  const cache = memoryCache();
  const site = createSite({ cache: () => cache, fetch: upstream.fetch });
  for (const env of [{ ASSETS: preview(), SITE_GATE: "open-preview" }, { ASSETS: preview(), SITE_GATE: "open-preview", SITE_PASSWORD: "open sesame" }] satisfies Env[]) {
    for (const path of ADDRESSES) {
      const response = await site.fetch(at(path), env, context());
      assert.equal(response.status, 200, path);
      assert.equal(response.headers.get("X-Robots-Tag"), null, path);
    }
    const ctx = context();
    const catalog = await site.fetch(at("/catalog.json"), env, ctx);
    assert.equal(catalog.headers.get("x-catalog-source"), "pinned");
    assert.deepEqual(await catalog.json(), PINNED_CATALOG);
    assert.equal(ctx.waiting.length, 0);
    assert.equal((await site.fetch(at("/"), env, context())).headers.get("WWW-Authenticate"), null);
    assert.equal(await (await site.fetch(at("/"), env, context())).text(), "<html>preview page</html>");
  }
  assert.equal(upstream.calls.length, 0, "the registry is never asked");
  assert.equal(cache.stored.size, 0);
});

test('SITE_GATE "open-preview" with an ordinary build serves it openly like "open": the page, and the live catalog', async () => {
  const site = createSite({ cache: memoryCache, fetch: registry().fetch });
  const env: Env = { ASSETS: assets, SITE_GATE: "open-preview" };
  const page = await site.fetch(at("/"), env, context());
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("X-Robots-Tag"), null);
  assert.equal(page.headers.get("WWW-Authenticate"), null);
  const catalog = await site.fetch(at("/catalog.json"), env, context());
  assert.equal(catalog.headers.get("x-catalog-source"), "live");
});

test('only the exact value "open-preview" opens a preview build: other values stay refused or not configured', async () => {
  const site = createSite({ cache: memoryCache, fetch: registry().fetch });
  for (const value of ["Open-Preview", "open-preview ", "open_preview", "preview", "openpreview", ""]) {
    const refused = await site.fetch(at("/"), { ASSETS: preview(), SITE_GATE: value }, context());
    assert.equal(refused.status, 503, JSON.stringify(value));
    assert.equal(await refused.text(), PREVIEW_REFUSAL);
    assert.equal(refused.headers.get("X-Robots-Tag"), "noindex");
    const unconfigured = await site.fetch(at("/"), { ASSETS: assets, SITE_GATE: value }, context());
    assert.equal(unconfigured.status, 503, JSON.stringify(value));
    assert.equal(await unconfigured.text(), "This site is not configured.");
    assert.equal(unconfigured.headers.get("X-Robots-Tag"), "noindex");
  }
});

test('"open-preview" leaves the other values as they were: "open" still refuses a preview build, "password" still asks for the password', async () => {
  const site = createSite({ cache: memoryCache, fetch: registry().fetch });
  const open = await site.fetch(at("/"), { ASSETS: preview(), SITE_GATE: "open" }, context());
  assert.equal(open.status, 503);
  assert.equal(await open.text(), PREVIEW_REFUSAL);
  const asked = await site.fetch(at("/"), { ASSETS: preview(), SITE_GATE: "password", SITE_PASSWORD: "open sesame" }, context());
  assert.equal(asked.status, 401);
  assert.equal(asked.headers.get("X-Robots-Tag"), "noindex");
});
