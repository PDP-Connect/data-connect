// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The site's Worker, in front of the static export (wrangler.jsonc). It answers /catalog.json with the published
// catalog, fresh within five minutes, and falls back to the copy built into the site. SITE_GATE has three values. "password": every request needs the
// preview password, and nothing is indexed. "open": no password, and a preview build is refused. "open-preview": no password and no noindex, and the build
// in the assets is served whether it is a preview build or an ordinary one; it exists so the site can be public while it shows the next release's services
// before that release is out, and is set back to "open", with an ordinary build, once the release and the connectors' catalog are published. Any other value is
// "not configured". A preview build (one built with the pinned catalog, which carries the marker file scripts/mark-pinned-build.ts writes) is served only
// behind the password or under "open-preview": otherwise every address answers 503. A preview build's /catalog.json is the pinned copy and never the registry's,
// under either gate that serves it. It also answers /downloads.json, the installers to give, and leads /download/<file> to that file and /download/latest to the one for the visitor's computer (releases.ts), under every gate that lets the request pass.

import type { Catalog } from "../src/app/catalog.ts";
import { isPreviewMarker, PREVIEW_MARKER_PATH, PREVIEW_REFUSAL } from "../src/app/catalog-source.ts";
import { DOWNLOAD_PATH } from "../src/app/downloads.ts";
import { type FetchFn, fetchPublishedCatalog } from "./registry.ts";
import { downloadTarget, fetchDownloads } from "./releases.ts";

/** The parts of the Workers runtime this file uses, declared here so the site needs no runtime type package. */
export interface Env {
  readonly ASSETS: { fetch(request: Request): Promise<Response> };
  readonly SITE_GATE?: string;
  readonly SITE_PASSWORD?: string;
}

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface SiteCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

const CATALOG_PATH = "/catalog.json";
const DOWNLOADS_PATH = "/downloads.json";
/** How long an answer read from elsewhere (the catalog, the release's files) is kept, in seconds. */
const LIVE_MAX_AGE = 300;
const REALM = 'Basic realm="DataConnect preview"';

async function digest(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

/** Equal digests, compared in time that does not depend on where they differ. */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  let differ = a.length ^ b.length;
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) differ |= (a[index] ?? 0) ^ (b[index] ?? 0);
  return differ === 0;
}

/** The password from a Basic authorization header; any user name. */
function password(request: Request): string | null {
  const header = request.headers.get("Authorization") ?? "";
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header.trim());
  if (!match?.[1]) return null;
  let decoded: string;
  try {
    decoded = new TextDecoder().decode(Uint8Array.from(atob(match[1]), (char) => char.charCodeAt(0)));
  } catch {
    return null;
  }
  const colon = decoded.indexOf(":");
  return colon === -1 ? null : decoded.slice(colon + 1);
}

/**
 * Whether the deployed assets are a preview build: they hold the marker file, with JSON whose kind is ours. Only the build writes that file into the
 * assets, and the answer depends on nothing in the request, so a visitor cannot set it; an HTML page at that path (or anything but our JSON) is not it.
 * Assets do not change within a deployment, so each is asked once. A failed read is not remembered, and counts as a preview build: closed, not open.
 * Only a definite answer (200 or 404) is remembered; any other status decides this request alone, and the next request asks again.
 */
const previewBuilds = new WeakMap<object, boolean>();
async function isPreviewBuild(request: Request, env: Env): Promise<boolean> {
  const known = previewBuilds.get(env.ASSETS);
  if (known !== undefined) return known;
  let preview: boolean;
  let definite: boolean;
  try {
    const response = await env.ASSETS.fetch(new Request(new URL(PREVIEW_MARKER_PATH, request.url).toString(), { method: "GET" }));
    preview = response.status === 200 && isPreviewMarker(await response.text());
    definite = response.status === 200 || response.status === 404;
  } catch {
    return true;
  }
  if (definite) previewBuilds.set(env.ASSETS, preview);
  return preview;
}

/** Null when the request may pass; otherwise the answer to give instead. */
async function gate(request: Request, env: Env): Promise<Response | null> {
  const closedByPassword = env.SITE_GATE === "password" && Boolean(env.SITE_PASSWORD);
  const publicPreview = env.SITE_GATE === "open-preview";
  // A preview build without the password gate shows nothing at all: no page, no asset, no catalog. "open-preview" is the one gate that serves it to everyone.
  if (!closedByPassword && !publicPreview && (await isPreviewBuild(request, env))) {
    return new Response(PREVIEW_REFUSAL, { headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8", "X-Robots-Tag": "noindex" }, status: 503 });
  }
  if (env.SITE_GATE === "open" || publicPreview) return null;
  if (env.SITE_GATE !== "password" || !env.SITE_PASSWORD) return new Response("This site is not configured.", { status: 503 });
  const given = password(request);
  if (given !== null && sameBytes(await digest(given), await digest(env.SITE_PASSWORD))) return null;
  return new Response("A password is needed to see this preview.", { headers: { "WWW-Authenticate": REALM }, status: 401 });
}

/**
 * Whether a request is for the marker file. The Worker reads that file itself, through the assets binding (isPreviewBuild), to decide what to serve; the public
 * never gets it. The path is compared as the assets would look it up: percent-escapes decoded, case ignored, repeated and trailing slashes ignored.
 */
function asksForMarker(request: Request): boolean {
  let path = new URL(request.url).pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    // An undecodable path is not the marker's.
  }
  return path.toLowerCase().replace(/\/+/g, "/").replace(/(.)\/$/, "$1") === PREVIEW_MARKER_PATH;
}

/** A path no asset has: the assets answer it with the site's own 404 page (wrangler.jsonc: not_found_handling "404-page"). */
const NO_SUCH_PAGE = "/this-page-does-not-exist";

/** The site's 404 page, as every unknown address gets it. */
async function notFound(request: Request, env: Env): Promise<Response> {
  const page = await env.ASSETS.fetch(new Request(new URL(NO_SUCH_PAGE, request.url).toString(), { method: request.method === "HEAD" ? "HEAD" : "GET" }));
  return new Response(request.method === "HEAD" ? null : page.body, { headers: page.headers, status: 404 });
}

function withHeader(response: Response, name: string, value: string): Response {
  const copy = new Response(response.body, response);
  copy.headers.set(name, value);
  return copy;
}

async function catalog(request: Request, env: Env, ctx: ExecutionContext, fetchFn: FetchFn, cache: SiteCache, gated: boolean): Promise<Response> {
  // A preview build was made from its pinned catalog (out/catalog.json), and answers that, never the registry's.
  if (await isPreviewBuild(request, env)) return withHeader(await env.ASSETS.fetch(request), "x-catalog-source", "pinned");
  const key = new Request(new URL(CATALOG_PATH, request.url).toString(), { method: "GET" });
  // While gated nothing is read from or put into the edge cache: a shared cache must never hold an answer meant for someone with the password.
  const cached = gated ? undefined : await cache.match(key);
  if (cached) return cached;
  try {
    const live: Catalog = await fetchPublishedCatalog(fetchFn);
    const body = JSON.stringify({ generated_at: live.generated_at, source_commit: live.source_commit, connectors: live.connectors });
    const headers = { "Cache-Control": `public, max-age=${LIVE_MAX_AGE}`, "Content-Type": "application/json; charset=utf-8", "x-catalog-source": "live" };
    if (!gated) ctx.waitUntil(cache.put(key, new Response(body, { headers })));
    return new Response(body, { headers });
  } catch {
    return withHeader(await env.ASSETS.fetch(request), "x-catalog-source", "built");
  }
}

async function downloads(request: Request, ctx: ExecutionContext, fetchFn: FetchFn, cache: SiteCache, gated: boolean): Promise<Response> {
  const key = new Request(new URL(DOWNLOADS_PATH, request.url).toString(), { method: "GET" });
  const cached = gated ? undefined : await cache.match(key);
  if (cached) return cached;
  try {
    const response = Response.json(await fetchDownloads(fetchFn), { headers: { "Cache-Control": `public, max-age=${LIVE_MAX_AGE}` } });
    if (!gated) ctx.waitUntil(cache.put(key, response.clone()));
    return response;
  } catch {
    // The page then sends its button to the release's own page. Not kept, so the next visitor asks again.
    return Response.json({ error: "The latest release could not be read." }, { headers: { "Cache-Control": "no-store" }, status: 503 });
  }
}

async function download(request: Request, env: Env, fetchFn: FetchFn): Promise<Response> {
  const target = await downloadTarget(fetchFn, new URL(request.url).pathname, request.headers.get("User-Agent") ?? "");
  if (target === null) return env.ASSETS.fetch(request);
  return new Response(null, { headers: { "Cache-Control": "no-store", Location: target }, status: 302 });
}

export function createSite({ cache, fetch: fetchFn }: { cache: () => SiteCache; fetch: FetchFn }) {
  return {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      const gated = env.SITE_GATE !== "open" && env.SITE_GATE !== "open-preview";
      // The marker's address is the site's 404 page under every gate value, before anything else is decided: the file is for the Worker's own reading.
      const answer = asksForMarker(request) ? await notFound(request, env) : ((await gate(request, env)) ?? (await route(request, env, ctx, gated)));
      // Every answer while gated is for one visitor: noindex, and private so that no shared cache keeps it.
      return gated ? withHeader(withHeader(answer, "X-Robots-Tag", "noindex"), "Cache-Control", "private, no-store") : answer;
    },
  };

  function route(request: Request, env: Env, ctx: ExecutionContext, gated: boolean): Promise<Response> {
    const { pathname } = new URL(request.url);
    const reads = request.method === "GET" || request.method === "HEAD";
    if (pathname === CATALOG_PATH && reads) return catalog(request, env, ctx, fetchFn, cache(), gated);
    if (pathname === DOWNLOADS_PATH && reads) return downloads(request, ctx, fetchFn, cache(), gated);
    if (pathname.startsWith(DOWNLOAD_PATH) && reads) return download(request, env, fetchFn);
    return env.ASSETS.fetch(request);
  }
}

// The Workers runtime adds `default`, the zone's cache, to the standard CacheStorage.
export default createSite({ cache: () => (caches as unknown as { readonly default: SiteCache }).default, fetch: (input, init) => fetch(input, init) });
