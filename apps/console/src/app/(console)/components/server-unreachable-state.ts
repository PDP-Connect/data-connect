// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export const UNREACHABLE_MARKER_KEY = "pdpp-server-unreachable-launch-v1";

type CookieDocument = Pick<Document, "cookie">;

export function markerFromCookie(cookie: string): string | null {
  const prefix = `${UNREACHABLE_MARKER_KEY}=`;
  const entry = cookie.split(";").map((part) => part.trim()).find((part) => part.startsWith(prefix));
  if (!entry) return null;
  try {
    return decodeURIComponent(entry.slice(prefix.length)) || null;
  } catch {
    return null;
  }
}

export function markUnreachableLaunch(launchId: string, documentRef?: CookieDocument): void {
  try {
    (documentRef ?? window.document).cookie = `${UNREACHABLE_MARKER_KEY}=${encodeURIComponent(launchId)}; Path=/; Max-Age=86400; SameSite=Lax`;
  } catch {
    // The restart path still works when cookies are restricted.
  }
}

export function stateAfterLaunchChange(previousLaunch: string | null, currentLaunch: string): "first" | "after-restart" {
  return previousLaunch && previousLaunch !== currentLaunch ? "after-restart" : "first";
}

export function clearUnreachableMarker(documentRef?: CookieDocument): void {
  try {
    const target = documentRef ?? window.document;
    target.cookie = `${UNREACHABLE_MARKER_KEY}=; Path=/; Max-Age=0; SameSite=Lax`;
    if (!documentRef) window.dispatchEvent(new window.Event("storage"));
  } catch {
    // Storage can be unavailable in restricted webviews; the page still renders.
  }
}
