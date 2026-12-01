// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { unstable_rethrow } from "next/navigation";
import { readConnectorManifests } from "../lib/rs-client.ts";

/** Names, marks and stream labels supplement the grant and approval records. */
export async function loadGrantConnectorManifests() {
  try {
    const { manifests, unreadableConnectorIds } = await readConnectorManifests();
    return { manifests, unavailable: unreadableConnectorIds.length > 0 };
  } catch (error) {
    unstable_rethrow(error);
    console.warn("Could not read connector display details for grants", error);
    return { manifests: [], unavailable: true };
  }
}
