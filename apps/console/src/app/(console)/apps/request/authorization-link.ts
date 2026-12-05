// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Only a dotted IPv4 address in 127.0.0.0/8 counts. A name such as "127.example.com" merely starts with "127.".
// The URL parser has already written any other IPv4 spelling (127.1, 0x7f.1) in this dotted form.
const LOOPBACK_IPV4 = /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/u;

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || LOOPBACK_IPV4.test(host);
}

/**
 * The address to open for a staged request, or null when there is none to offer. The address is built here, from
 * the authorization server's own origin and the staged request, and nothing the server or the app sent is copied
 * into it: it is that server's `/consent` page with exactly one `request_uri`, and no extra query field, fragment
 * or sign-in details. The origin must be https, or http only on this computer, as the server itself accepts for
 * loopback.
 */
export function stagedConsentHref(authorizationServerOrigin: string | null, requestUri: string | null): string | null {
  if (!(authorizationServerOrigin && requestUri)) {
    return null;
  }
  let server: URL;
  try {
    server = new URL(authorizationServerOrigin);
  } catch {
    return null;
  }
  if (!(server.protocol === "https:" || (server.protocol === "http:" && isLoopbackHost(server.hostname)))) {
    return null;
  }
  const link = new URL("/consent", server.origin);
  link.searchParams.set("request_uri", requestUri);
  return link.href;
}

/**
 * True when the address the server offered is exactly the link `stagedConsentHref` builds: this server's `/consent`
 * page with the staged request as its one `request_uri`, and no sign-in details, extra field or fragment. Any other
 * address the server offered, even a well-formed https one, is not that link.
 */
export function isStagedConsentHref(
  offered: string,
  authorizationServerOrigin: string | null,
  requestUri: string | null
): boolean {
  const built = stagedConsentHref(authorizationServerOrigin, requestUri);
  if (!built) {
    return false;
  }
  let offeredUrl: URL;
  try {
    offeredUrl = new URL(offered);
  } catch {
    return false;
  }
  const own = new URL(built);
  return (
    offeredUrl.origin === own.origin &&
    offeredUrl.pathname === own.pathname &&
    offeredUrl.username === "" &&
    offeredUrl.password === "" &&
    offeredUrl.hash === "" &&
    [...offeredUrl.searchParams.entries()].length === 1 &&
    offeredUrl.searchParams.getAll("request_uri").length === 1 &&
    offeredUrl.searchParams.get("request_uri") === requestUri
  );
}
