// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export type UnreachableState = "first" | "after-restart";

export function unreachableTitle(desktop: boolean, state: UnreachableState = "first"): string {
  if (!desktop) return "Can't reach the server";
  return state === "after-restart" ? "DataConnect still can't start" : "DataConnect needs to restart";
}

export function unreachableDesktopBody(state: UnreachableState): string {
  return state === "after-restart"
    ? "Part of the app did not start in the background."
    : "Part of the app stopped running in the background. Quit DataConnect and open it again.";
}

export function unreachableReport(appVersion: string, os: string): string {
  return `What failed: Part of the app stopped responding.\nApp version: ${appVersion}\nOS: ${os}`;
}
