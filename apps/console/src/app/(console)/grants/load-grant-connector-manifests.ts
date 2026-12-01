// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { unstable_rethrow } from "next/navigation";
import { listConnectorManifests } from "../lib/rs-client.ts";

/** Names, marks and stream labels supplement the grant and approval records. */
export async function loadGrantConnectorManifests() {
  try {
    return { manifests: await listConnectorManifests(), unavailable: false };
  } catch (error) {
    unstable_rethrow(error);
    console.warn("Could not read connector display details for grants", error);
    return { manifests: [], unavailable: true };
  }
}
