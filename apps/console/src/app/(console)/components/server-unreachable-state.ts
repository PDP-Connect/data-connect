// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export const UNREACHABLE_MARKER_KEY = "pdpp-server-unreachable-launch-v1";

export function stateAfterLaunchChange(previousLaunch: string | null, currentLaunch: string): "first" | "after-restart" {
  return previousLaunch && previousLaunch !== currentLaunch ? "after-restart" : "first";
}

export function clearUnreachableMarker(storage?: Pick<Storage, "removeItem">): void {
  try {
    (storage ?? window.localStorage).removeItem(UNREACHABLE_MARKER_KEY);
    if (!storage) window.dispatchEvent(new window.Event("storage"));
  } catch {
    // Storage can be unavailable in restricted webviews; the page still renders.
  }
}
