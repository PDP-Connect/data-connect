// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || host.startsWith("127.");
}

/**
 * The address to open for a staged request, or null when it must be shown as text. The authorization server
 * answered a request an app made, so its address is only trusted when it is where this server's own consent
 * page for this request lives: an absolute https address (http only on this computer, as the server itself
 * accepts for loopback), on the authorization server's own origin, at `/consent`, naming the staged request,
 * with no sign-in details in it. Anything else, whatever its scheme, is not a link.
 */
export function stagedAuthorizationHref(
  value: string,
  authorizationServerOrigin: string | null,
  requestUri: string | null
): string | null {
  if (!(authorizationServerOrigin && requestUri)) {
    return null;
  }
  let url: URL;
  let server: URL;
  try {
    url = new URL(value);
    server = new URL(authorizationServerOrigin);
  } catch {
    return null;
  }
  const schemeAllowed = url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname));
  const matches =
    url.origin === server.origin &&
    url.pathname === "/consent" &&
    url.searchParams.get("request_uri") === requestUri &&
    url.username === "" &&
    url.password === "";
  return schemeAllowed && matches ? url.href : null;
}
