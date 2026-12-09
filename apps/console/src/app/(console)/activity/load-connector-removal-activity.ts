// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { unstable_rethrow } from "next/navigation";
import { getOwnerToken, getRsInternalUrl } from "../lib/owner-token.ts";
import { parseConnectorRemovals, type ConnectorRemovalFeed } from "./connector-removal-activity.ts";

const PATH = "/v1/owner/connector-install/definitions/activity";

/** The reference server, not a Console role guess, checks the request's bearer for administrator access. */
export async function loadConnectorRemovalActivity(before: string): Promise<ConnectorRemovalFeed> {
  try {
    const token = await getOwnerToken();
    const query = new URLSearchParams({ before });
    const response = await fetch(`${getRsInternalUrl()}${PATH}?${query}`, {
      cache: "no-store",
      headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    // Admin/member distinction, old servers, and trouble with this optional
    // history source must not break Activity or surface a raw error.
    return response.ok ? parseConnectorRemovals(await response.json()) : { removals: [], truncated: false };
  } catch (error) {
    unstable_rethrow(error);
    return { removals: [], truncated: false };
  }
}
