// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { emitSpineEvent } from "../../lib/spine.ts";
import { foldConnectorSummaryStreamFacts } from "../../server/connector-summary-read-model.ts";
import { systemScope } from "../../server/person-scope.ts";
import {
  getConnectorSummaryForRoute,
  invalidateConnectorSummariesCache,
  listConnectorSummaries,
  listConnectorSummaryPage,
} from "../../server/ref-control.ts";
import { scopeFor } from "./scope-for.ts";

export function recountManifest(connectorId: string, version: string, cursorField?: string) {
  return {
    capabilities: { public_listing: { tier: "supported" } },
    connector_id: connectorId,
    display_name: "Recount probe",
    protocol_version: "0.1.0",
    streams: [{
      coverage_strategy: "full_inventory",
      name: "messages",
      primary_key: ["id"],
      ...(cursorField ? { cursor_field: cursorField } : {}),
      schema: {
        properties: { at: { format: "date-time", type: "string" }, id: { type: "string" } },
        required: ["id"],
        type: "object",
      },
    }],
    version,
  };
}

export async function readRecountSummary(instanceId: string) {
  invalidateConnectorSummariesCache();
  const [detail, fullList, retainedPage] = await Promise.all([
    getConnectorSummaryForRoute(instanceId),
    listConnectorSummaries(null, { scope: scopeFor("owner_local") }),
    listConnectorSummaryPage(null, { limit: 10, scope: scopeFor("owner_local"), profile: "retained_count_summary" }),
  ]);
  assert.ok(detail);
  for (const entries of [fullList, retainedPage.data]) {
    const listed = entries.find((entry) => entry.connector_instance_id === instanceId);
    assert.ok(listed, "the connection must be listed");
    assert.deepEqual(
      [listed.total_records, listed.total_records_state],
      [detail.total_records, detail.total_records_state],
      "the list and the source page must agree on the saved count and its state"
    );
  }
  return detail;
}

export async function recordEmptyFullInventorySync(instanceId: string, connectorId: string) {
  const runId = `run_${instanceId}`;
  await emitSpineEvent({
    actor_id: connectorId,
    actor_type: "runtime",
    data: {
      collection_facts: {
        reference_only: true,
        schema_version: 1,
        // The sync measured its inventory boundary and emitted no changed records.
        streams: [{ checkpoint: "committed", collected: 0, considered: 1, stream: "messages" }],
      },
      connection_id: instanceId,
      connector_instance_id: instanceId,
      source: { id: connectorId, kind: "connector" },
    },
    event_type: "run.completed",
    object_id: runId,
    object_type: "run",
    run_id: runId,
    status: "succeeded",
  });
  await foldConnectorSummaryStreamFacts(systemScope("fold stream facts for recount test fixture"), [instanceId]);
}
