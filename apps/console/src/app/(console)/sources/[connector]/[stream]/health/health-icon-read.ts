// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { unstable_rethrow } from "next/navigation";
import { ResourceServerHttpError } from "../../../../lib/owner-token.ts";
import { listConnectorManifests, type ConnectorManifest } from "../../../../lib/rs-client.ts";
import { optionalServerData, readServerData } from "../../../../lib/server-read.ts";

// Icons are decoration; they may wait briefly, never for the catalog's full timeout.
const ICON_READ_DEADLINE_MS = 250;

export async function readHealthIconCatalog(): Promise<ConnectorManifest[] | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<{ available: false }>(resolve => {
    timer = setTimeout(() => resolve({ available: false }), ICON_READ_DEADLINE_MS);
  });
  try {
    const result = await Promise.race([
      readServerData(optionalServerData(listConnectorManifests())),
      deadline,
    ]);
    return result.available ? result.data : null;
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof ResourceServerHttpError && error.status >= 500 && error.status < 600) return null;
    throw error;
  } finally { clearTimeout(timer); }
}
