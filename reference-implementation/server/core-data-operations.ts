// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The Core resource-server operations (Core section 8) as the HTTP layer sees them before a route runs: the paths, the
 * one contract version this server answers with, and the answer when the request never reaches its route.
 */

export const CORE_API_VERSION = "0.1";

/** List streams, stream metadata, list records, one record (read and delete), and get a blob. */
const CORE_DATA_PATH = /^\/v1\/(?:streams(?:\/[^/?]+(?:\/records(?:\/[^/?]+)?)?)?|blobs\/[^/?]+)(?:\?|$)/;

/** An absent field selects the version this server has. Any other value than that version selects none. */
export function selectsCoreVersion(requestedVersion: unknown): boolean {
  return requestedVersion === undefined || requestedVersion === CORE_API_VERSION;
}

export interface RouterRefusal {
  readonly body: { readonly error: { code: string; message: string; request_id: string; type: string } };
  readonly headers: Readonly<Record<string, string>>;
}

const MESSAGES: Readonly<Record<number, string>> = {
  400: "The request address holds an escape sequence that is not valid.",
  404: "No operation has this method and address.",
  414: "A part of the request address is too long.",
  431: "The request address and headers together are too long.",
};

/**
 * The answer to a request for a Core operation that the HTTP layer refuses before a route runs, with the same error
 * shape and version field as the operation's own answers. Null when the address is not a Core operation's. An address
 * that could not be read may be one, so it gets this answer too.
 */
export function refusalBeforeCoreRoute(request: {
  readonly requestId: string;
  readonly requestedVersion: unknown;
  readonly status: number;
  readonly url: string | null;
}): RouterRefusal | null {
  const { requestId, requestedVersion, status, url } = request;
  if (url !== null && !CORE_DATA_PATH.test(url)) {
    return null;
  }
  const missing = status === 404;
  return {
    body: {
      error: {
        code: missing ? "not_found" : "invalid_request",
        message: MESSAGES[status] ?? "The request could not be read.",
        request_id: requestId,
        type: missing ? "not_found_error" : "invalid_request_error",
      },
    },
    headers: {
      "Cache-Control": "private, no-store",
      "Request-Id": requestId,
      ...(selectsCoreVersion(requestedVersion) ? { "PDPP-Version": CORE_API_VERSION } : {}),
    },
  };
}
