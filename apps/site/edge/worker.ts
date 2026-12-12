// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The site's Worker, in front of the static export (wrangler.jsonc). It answers /catalog.json with the published
// catalog, fresh within five minutes, and falls back to the copy built into the site. While SITE_GATE is
// "password" every request needs the preview password, and nothing is indexed.

import type { Catalog } from "../src/app/catalog.ts";
import { type FetchFn, fetchPublishedCatalog } from "./registry.ts";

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
const CATALOG_MAX_AGE = 300;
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

/** Null when the request may pass; otherwise the answer to give instead. */
async function gate(request: Request, env: Env): Promise<Response | null> {
  if (env.SITE_GATE === "open") return null;
  if (env.SITE_GATE !== "password" || !env.SITE_PASSWORD) return new Response("This site is not configured.", { status: 503 });
  const given = password(request);
  if (given !== null && sameBytes(await digest(given), await digest(env.SITE_PASSWORD))) return null;
  return new Response("A password is needed to see this preview.", { headers: { "WWW-Authenticate": REALM }, status: 401 });
}

function withHeader(response: Response, name: string, value: string): Response {
  const copy = new Response(response.body, response);
  copy.headers.set(name, value);
  return copy;
}

async function catalog(request: Request, env: Env, ctx: ExecutionContext, fetchFn: FetchFn, cache: SiteCache): Promise<Response> {
  const key = new Request(new URL(CATALOG_PATH, request.url).toString(), { method: "GET" });
  const cached = await cache.match(key);
  if (cached) return cached;
  try {
    const live: Catalog = await fetchPublishedCatalog(fetchFn);
    const body = JSON.stringify({ generated_at: live.generated_at, source_commit: live.source_commit, connectors: live.connectors });
    const headers = { "Cache-Control": `public, max-age=${CATALOG_MAX_AGE}`, "Content-Type": "application/json; charset=utf-8", "x-catalog-source": "live" };
    ctx.waitUntil(cache.put(key, new Response(body, { headers })));
    return new Response(body, { headers });
  } catch {
    return withHeader(await env.ASSETS.fetch(request), "x-catalog-source", "built");
  }
}

export function createSite({ cache, fetch: fetchFn }: { cache: () => SiteCache; fetch: FetchFn }) {
  return {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      const refused = await gate(request, env);
      const gated = env.SITE_GATE !== "open";
      const answer = refused ?? (await route(request, env, ctx));
      return gated ? withHeader(answer, "X-Robots-Tag", "noindex") : answer;
    },
  };

  function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === CATALOG_PATH && (request.method === "GET" || request.method === "HEAD")) return catalog(request, env, ctx, fetchFn, cache());
    return env.ASSETS.fetch(request);
  }
}

// The Workers runtime adds `default`, the zone's cache, to the standard CacheStorage.
export default createSite({ cache: () => (caches as unknown as { readonly default: SiteCache }).default, fetch: (input, init) => fetch(input, init) });
