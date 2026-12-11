// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { RefConnectorSummary } from "../lib/ref-client.ts";

/** The connection's own id: the connector instance id where the server gives one, else the connection id. */
export function connectorInstanceIdForConnection(summary: RefConnectorSummary): string {
  return summary.connector_instance_id ?? summary.connection_id;
}
