// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { pairwiseClientReadMap, type PairwiseReadToken } from "./pairwise-rs-identity.ts";

const RECORD_DETAIL = /^\/v1\/streams\/([^/]+)\/records\/[^/]+$/;

type Introspection = PairwiseReadToken & { active: boolean; pdpp_token_kind?: unknown };

/**
 * Translate a stored selector in a legacy hosted tool's record request into the app's handle before the RS read.
 * Only the request is translated: the response is the RS's public, pairwise answer and is never rewritten back to
 * the stored id, so no public MCP path returns one.
 */
export function createHostedRecordFetch(
  resource: string,
  introspect: (token: string) => Promise<Introspection>,
  fetchImpl: typeof fetch = globalThis.fetch
): typeof fetch {
  const origin = new URL(resource).origin;
  return async (input, init) => {
    if (input instanceof Request || init?.method !== "GET") return fetchImpl(input, init);
    const url = new URL(input);
    const route = RECORD_DETAIL.exec(url.pathname);
    const [storedId, ...duplicates] = url.searchParams.getAll("connection_id");
    const authorization = new Headers(init.headers).get("authorization");
    if (url.origin !== origin || !route?.[1] || !storedId || duplicates.length > 0 ||
        url.searchParams.has("instance_id") || !authorization?.startsWith("Bearer ")) {
      return fetchImpl(input, init);
    }

    let handle: string | undefined;
    try {
      const info = await introspect(authorization.slice(7));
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
    // The answer is returned as the RS wrote it: pairwise, with no stored id. Only the request is translated.
    return fetchImpl(url, init);
  };
}
