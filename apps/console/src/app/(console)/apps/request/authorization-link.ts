// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The address to open for a staged request, or null when there is none to offer.
 *
 * The authorization server offers an address for the request an app made, and which host it names depends on how the
 * server is reached: the browser's host in one layout, the address the console called it on in another. So the host
 * is not trusted and nothing the server sent is copied into the link. The offered address only has to be this
 * server's consent page for exactly this request: an http or https address, the path `/consent`, one `request_uri`
 * equal to the staged request's, and no sign-in details, extra field or fragment. The link is then the console's
 * own `/consent` path for that request, on whatever address the owner already has open; the console forwards it to
 * the authorization server (`src/proxy.ts`), in every layout.
 */
export function stagedConsentHref(offered: string, requestUri: string | null): string | null {
  if (!requestUri) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(offered);
  } catch {
    return null;
  }
  const searchEntries = [...url.searchParams.entries()];
  const ok =
    (url.protocol === "http:" || url.protocol === "https:") &&
    url.pathname === "/consent" &&
    url.username === "" &&
    url.password === "" &&
    url.hash === "" &&
    searchEntries.length === 1 &&
    searchEntries[0]?.[0] === "request_uri" &&
    searchEntries[0]?.[1] === requestUri;
  // The same shape the authorization server writes (buildPendingConsentAuthorizationUrl), without its origin.
  return ok ? `/consent?request_uri=${encodeURIComponent(requestUri)}` : null;
}
