// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { pairwiseClientReadMap, type PairwiseReadToken } from "./pairwise-rs-identity.ts";

const BEARER = /^bearer +(\S.*)$/i;
const RECORD_DETAIL = /^\/v1\/streams\/([^/]+)\/records\/[^/]+$/;

type Introspection = PairwiseReadToken & { active: boolean; pdpp_token_kind?: unknown };

/**
 * Translate the stored ids emitted by the legacy hosted tools before the RS read.
 *
 * Scope of the legacy shape: only a request that itself names a stored id (`connection_id=<stored id>`, as a saved
 * legacy handle replays) gets that same id echoed back in the answer, because those clients match saved results on
 * it. A request that carries a handle (`instance_id`), or names nothing, is passed through and answered with the
 * pairwise envelope, so a caller never receives a stored id it did not present.
 */
export function createHostedRecordFetch(
  resource: string,
  introspect: (token: string) => Promise<Introspection>,
  fetchImpl: typeof fetch = globalThis.fetch
): typeof fetch {
  const origin = new URL(resource).origin;
  return async (input, init) => {
    // A fetch takes the method and headers from `init` when it has them, else from a `Request` input, else the
    // defaults (GET, no headers). The method name is case-insensitive and so is the authorization scheme.
    const request = input instanceof Request ? input : undefined;
    const target = input instanceof Request ? input.url : input;
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    if (method !== "GET") return fetchImpl(input, init);
    const url = new URL(target);
    const route = RECORD_DETAIL.exec(url.pathname);
    const [storedId, ...duplicates] = url.searchParams.getAll("connection_id");
    const authorization = new Headers(init?.headers ?? request?.headers).get("authorization");
    const token = authorization ? BEARER.exec(authorization)?.[1] : undefined;
    if (url.origin !== origin || !route?.[1] || !storedId || duplicates.length > 0 ||
        url.searchParams.has("instance_id") || !token) {
      return fetchImpl(input, init);
    }

    let handle: string | undefined;
    try {
      const info = await introspect(token);
      const sourceId = info.grant?.source?.id;
      if (info.active && info.pdpp_token_kind === "client" && typeof sourceId === "string") {
        const stream = decodeURIComponent(route[1]);
        handle = pairwiseClientReadMap(info, sourceId, stream).byInternalId.get(storedId);
      }
    } catch {
      // The RS remains responsible for the authentication and selector errors.
    }
    if (!handle) return fetchImpl(input, init);
    url.searchParams.delete("connection_id");
    url.searchParams.set("instance_id", handle);
    return projectHostedRecord(await fetchImpl(request ? new Request(url, request) : url, init), url, handle, storedId);
  };
}

async function projectHostedRecord(response: Response, url: URL, handle: string, storedId: string): Promise<Response> {
  if (!response.ok) return response;
  // A proxy can answer a success with an empty or non-JSON body: the caller's own response handling deals with it.
  let parsed: unknown;
  try {
    parsed = await response.clone().json();
  } catch {
    return response;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return response;
  const record = parsed as Record<string, unknown>;
  if (record.object !== "record" || record.instance_id !== handle) return response;

  // These legacy MCP clients match saved results using the same identity
  // they originally received from hosted search. The RS response remains
  // in its public shape when read directly.
  // The self link replays the call: it keeps the query the caller sent and swaps only the selector back.
  const self = new URL(url);
  self.searchParams.delete("instance_id");
  self.searchParams.set("connection_id", storedId);
  const { connector_key, ...fields } = record;
  const legacy: Record<string, unknown> = { connector_key, connection_id: storedId };
  for (const [key, value] of Object.entries(fields)) {
    if (key === "instance_id") {
      legacy.connector_instance_id = storedId;
      legacy.instance_id = storedId;
    } else if (key === "links") {
      legacy.links = { ...record.links as object, self: `${self.pathname}${self.search}` };
    } else {
      legacy[key] = value;
    }
  }
  return legacyHostedResponse(response, legacy);
}

// Headers that describe the bytes of the upstream body. The body is rewritten here, so they would be false.
const BODY_DESCRIBING_HEADERS = ["content-length", "content-encoding", "etag", "digest", "content-digest", "repr-digest", "content-md5"];

function legacyHostedResponse(response: Response, body: Record<string, unknown>): Response {
  const headers = new Headers(response.headers);
  for (const name of BODY_DESCRIBING_HEADERS) headers.delete(name);
  return Response.json(body, { headers, status: response.status });
}
