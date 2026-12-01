// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { presentTimelineRecords } from "@pdpp/operator-ui/explore/explore-data-assembler";
import type { ReadRecordReference } from "pdpp-reference-implementation/app-history";
import { isMixedFeedRow } from "../explore/explore-presentation.ts";
import type { DashboardDataSource } from "./data-source.ts";
import type { RefConnectorIdentitySummariesResponse } from "./ref-client.ts";
import type { getRecord, StreamRecord } from "./rs-client.ts";

type RecordReader = Pick<DashboardDataSource, "listConnectorManifests"> & {
  listConnectorSummaries: (options: { connectionRouteId: string; profile: "identity_inventory" }) => Promise<RefConnectorIdentitySummariesResponse>;
  getRecord: (...args: Parameters<typeof getRecord>) => Promise<StreamRecord | null>;
};

export async function resolveReadRecords(references: readonly ReadRecordReference[], reader: RecordReader) {
  if (references.length === 0) {
    return [];
  }
  const connectionIds = [...new Set(references.map(reference => reference.connection_id))];
  const sources = await Promise.all(connectionIds.map(async connectionId => {
    const result = await reader.listConnectorSummaries({ connectionRouteId: connectionId, profile: "identity_inventory" });
    return result.data.find(source => source.connection_id === connectionId);
  }));
  const byId = new Map(sources.flatMap(source => source ? [[source.connection_id, source] as const] : []));
  const records = await Promise.all(references.map(async reference => {
    const source = byId.get(reference.connection_id);
    if (!source) {
      return null;
    }
    const record = await reader.getRecord(source.connector_id, reference.stream, reference.record_id, { connectionId: source.connection_id });
    if (!record) {
      return null;
    }
    return {
      connector_id: source.connector_id,
      connector_instance_id: source.connector_instance_id,
      stream: reference.stream,
      record_key: record.id,
      emitted_at: record.emitted_at,
      data: record.data,
      object: "timeline_record" as const,
    };
  }));
  const resolved = records.filter(record => record !== null);
  if (!resolved.length) {
    return [];
  }
  const entries = await presentTimelineRecords(
    resolved,
    sources.filter(source => source !== undefined),
    reader
  );
  return entries.filter(entry => isMixedFeedRow(entry));
}
