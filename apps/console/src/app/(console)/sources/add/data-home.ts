// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Where the copy of the person's data lives, and the one sentence that says so near the top of a
 * service's add page. The desktop app runs the server on the person's own computer and says so to
 * the console (the same fact settings use); anything else is a server the person runs.
 */
export type DataHome = "desktop" | "server";

export function dataHome(env: Readonly<Record<string, string | undefined>> = process.env): DataHome {
  return env.PDPP_MANAGED_DESKTOP_HOST === "1" ? "desktop" : "server";
}

export function savesDataLine(name: string, home: DataHome): string {
  return home === "desktop" ? `This saves your ${name} data on this computer.` : `This saves your ${name} data on your server.`;
}
