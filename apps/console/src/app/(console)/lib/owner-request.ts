// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a console call to the authorization or resource server may take from its caller.
 *
 * The console forwards the signed-in person's session to the servers (see `withOwnerSessionCookie`). The
 * wrappers that do it used to spread the caller's whole `RequestInit` into the request, so the headers a
 * request carried depended on every call site. The wrappers now take `OwnerRequestOptions` and copy from it
 * only the two things below, so what a request can carry is decided here, in one place, and reading a
 * wrapper's own `fetch` is enough to know it:
 *
 * - `ownerRequestFields` copies the request line and body (`method`, `body`, `signal`, `cache`) and nothing else.
 * - `ownerRequestHeaders` copies only the content headers named in `OwnerRequestHeaders`. A `cookie`,
 *   `authorization` or `x-pdpp-csrf` header a caller passes (past the type, through a cast) is dropped:
 *   the session, bearer and CSRF twin are attached by the wrapper, never by a caller.
 *
 * The People access check (`reference-implementation/test/helpers/people/console-forward.ts`) reads a call to
 * either function inside a `fetch` as a header source it can resolve. Do not widen them to copy a name that can
 * carry a credential.
 */

/** The content headers a caller may set. The key spellings are the ones the console already uses. */
export interface OwnerRequestHeaders {
  Accept?: string;
  accept?: string;
  "Content-Type"?: string;
  "content-type"?: string;
  "If-Match"?: string;
  "x-dc-browse-text"?: string;
}

export interface OwnerRequestOptions {
  method?: string;
  body?: BodyInit | null;
  signal?: AbortSignal | null;
  cache?: RequestCache;
  headers?: OwnerRequestHeaders;
}

const CONTENT_HEADERS = new Set(["accept", "content-type", "if-match", "x-dc-browse-text"]);

/** The request line and body of `options`, with no header. */
export function ownerRequestFields(options: OwnerRequestOptions = {}): Pick<RequestInit, "method" | "body" | "signal" | "cache"> {
  return {
    ...(options.method === undefined ? {} : { method: options.method }),
    ...(options.body === undefined ? {} : { body: options.body }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.cache === undefined ? {} : { cache: options.cache }),
  };
}

/** The content headers of `headers`, and no other. */
export function ownerRequestHeaders(headers: OwnerRequestHeaders | undefined): Record<string, string> {
  const copied: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (typeof value === "string" && CONTENT_HEADERS.has(name.toLowerCase())) copied[name] = value;
  }
  return copied;
}
