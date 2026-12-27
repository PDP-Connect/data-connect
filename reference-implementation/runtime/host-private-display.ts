// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Whether the desktop app can show a browser on a display of its own. On Linux a background sync asks for one, so that
 * its window never opens on the person's screen. Nothing else asks: not a sync a person starts, not a sign-in, not
 * another system, not a server without the desktop app.
 */

import { parseNekoBrowserSurfaceRuntimeConfig } from "./browser-surface-leases.ts";

const CAPABILITIES_PROTOCOL_VERSION = 1;
/** The answer comes from the same computer and starts nothing. */
const CAPABILITIES_TIMEOUT_MS = 2000;

export interface PrivateDisplayHost {
  readonly endpoint: string;
  readonly fetchImpl?: (input: string, init: RequestInit) => Promise<Pick<Response, "json" | "ok">>;
  readonly timeoutMs?: number;
  readonly token: string;
}

export function asksForPrivateDisplay(priorityClass: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "linux" && priorityClass === "background";
}

/** An older app does not know the question. No answer, or one that cannot be read, is no. */
export async function hostHasPrivateDisplay({
  endpoint,
  fetchImpl = fetch,
  timeoutMs = CAPABILITIES_TIMEOUT_MS,
  token,
}: PrivateDisplayHost): Promise<boolean> {
  try {
    const response = await fetchImpl(`${endpoint.replace(/\/$/, "")}/browser-surface/capabilities`, {
      headers: { authorization: `Bearer ${token}` },
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const answer = response.ok ? ((await response.json()) as Record<string, unknown> | null) : null;
    return answer?.protocol_version === CAPABILITIES_PROTOCOL_VERSION && answer.private_display === true;
  } catch {
    return false;
  }
}

/** Whether a background sync that opens a browser would be refused here now, for want of a display. */
export async function privateDisplayMissing(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): Promise<boolean> {
  if (!asksForPrivateDisplay("background", platform)) {
    return false;
  }
  const { host } = parseNekoBrowserSurfaceRuntimeConfig(env);
  return host && !host.headless ? !(await hostHasPrivateDisplay(host)) : false;
}
