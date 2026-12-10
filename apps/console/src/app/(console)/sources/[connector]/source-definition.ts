// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { unstable_rethrow } from "next/navigation";
import { connectorDefinitionKey, connectorDefinitionsByKey } from "../../lib/connection-catalog.ts";
import type { ConnectorDefinition } from "../../lib/connector-definition.ts";
import { listOwnerConnectorTemplates } from "../../lib/rs-client.ts";

/** What this server knows of where a data source's definition came from; absent when the read did not answer. */
export async function readSourceDefinition(connectorId: string): Promise<ConnectorDefinition | undefined> {
  try {
    return connectorDefinitionsByKey(await listOwnerConnectorTemplates()).get(connectorDefinitionKey(connectorId));
  } catch (error) {
    unstable_rethrow(error);
    return undefined;
  }
}
