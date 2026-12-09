"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { revalidatePath } from "next/cache";

export type DefinitionRemovalResult = { ok: true } | { ok: false; reason: "changed" | "in_use" | "unavailable" };

// Bound to one exact definition revision and used as a form action; the form's previous state and data are not needed.
// The Remove button lives in connect-parts, which many client pages import. Loading the
// server-side install client and access check here, not at module top, keeps them out of
// every importer's module graph (in tests they would load the server-only owner token).
export async function removeConnectorDefinitionAction(connectorId: string, revision: string): Promise<DefinitionRemovalResult> {
  const { requireDashboardAccess } = await import("../../lib/dashboard-access.ts");
  const installClient = await import("../../lib/connector-install-client.ts");
  await requireDashboardAccess();
  try {
    await installClient.removeConnectorDefinition(connectorId, revision);
    revalidatePath("/data-sources");
    revalidatePath("/data-sources/add");
    revalidatePath("/data-sources/add/[connector]", "page");
    revalidatePath("/activity");
    return { ok: true };
  } catch (err) {
    if (err instanceof installClient.ConnectorDefinitionChangedError) return { ok: false, reason: "changed" };
    return { ok: false, reason: err instanceof installClient.ConnectorDefinitionInUseError ? "in_use" : "unavailable" };
  }
}
