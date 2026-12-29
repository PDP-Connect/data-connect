// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { unstable_rethrow } from "next/navigation";
import { connectorDefinitionKey, connectorDefinitionsByKey } from "../../lib/connection-catalog.ts";
import { exactConnectorFamilies } from "../../lib/connector-install-presentation.ts";
import { listOwnerConnectorTemplates } from "../../lib/rs-client.ts";

/** Use the registrations already read for this page to distinguish independent package names. */
export async function readSourceDefinition(connectorId: string, manifestKeys: readonly string[] = []) {
  const templates = await listOwnerConnectorTemplates().catch((error: unknown) => {
    unstable_rethrow(error);
    return null;
  });
  const definitions = connectorDefinitionsByKey(templates ?? []);
  return {
    definition: definitions.get(connectorDefinitionKey(connectorId)),
    exactFamilies: exactConnectorFamilies([...manifestKeys, ...definitions.keys()]),
    registrationUnavailable: templates === null,
  };
}
