"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { revalidatePath } from "next/cache";
import * as installClient from "../../lib/connector-install-client.ts";
import { requireDashboardAccess } from "../../lib/dashboard-access.ts";

export type DefinitionRemovalResult = { ok: true } | { ok: false; reason: "in_use" | "unavailable" };

// Bound to one connector and used as a form action; the form's previous state and data are not needed.
export async function removeConnectorDefinitionAction(connectorId: string): Promise<DefinitionRemovalResult> {
  await requireDashboardAccess();
  try {
    await installClient.removeConnectorDefinition(connectorId);
    revalidatePath("/data-sources");
    revalidatePath("/data-sources/add");
    revalidatePath("/data-sources/add/[connector]", "page");
    revalidatePath("/activity");
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err instanceof installClient.ConnectorDefinitionInUseError ? "in_use" : "unavailable" };
  }
}
