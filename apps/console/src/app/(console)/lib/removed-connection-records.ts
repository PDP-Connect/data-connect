// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { rethrowControlFlow } from "./control-flow.ts";
import { getOwnerToken, getRsInternalUrl } from "./owner-token.ts";
import { verifyDashboardSession } from "./verify-session.ts";

import type { RemovedConnectionRecords, RemovedConnectionRecordsRead } from "./removed-connection-records-model.ts";

export type { RemovedConnectionRecords, RemovedConnectionRecordsRead, RemovedConnectionService } from "./removed-connection-records-model.ts";

const PATH = "/v1/owner/removed-connection-records";

async function request(path: string, init?: RequestInit): Promise<Response> {
  await verifyDashboardSession();
  const token = await getOwnerToken();
  return fetch(`${getRsInternalUrl()}${path}`, {
    ...init,
    cache: "no-store",
    headers: { Authorization: `Bearer ${token}`, ...(init?.headers ?? {}) },
  });
}

interface WireService {
  connection_count: number;
  connection_ids: string[];
  connector_id: string;
  display_name: string | null;
  kept: boolean;
  record_count: number;
}

export async function listRemovedConnectionRecords(): Promise<RemovedConnectionRecords> {
  const response = await request(PATH);
  if (!response.ok) throw new Error(`Could not load records from removed connections (${response.status}).`);
  const body = (await response.json()) as {
    data?: { connection_count?: number; record_count?: number; services?: WireService[] };
  };
  const data = body.data ?? {};
  return {
    connectionCount: Number(data.connection_count ?? 0),
    recordCount: Number(data.record_count ?? 0),
    services: (data.services ?? []).map((service) => ({
      connectionCount: service.connection_count,
      connectionIds: service.connection_ids,
      connectorId: service.connector_id,
      displayName: service.display_name,
      kept: service.kept,
      recordCount: service.record_count,
    })),
  };
}

/** A failed read is `unavailable`, never an empty list: the page then says it could not check, rather than that nothing is stored. */
export async function readRemovedConnectionRecords(): Promise<RemovedConnectionRecordsRead> {
  try {
    return { records: await listRemovedConnectionRecords(), state: "ready" };
  } catch (error) {
    rethrowControlFlow(error);
    return { state: "unavailable" };
  }
}

export async function keepRemovedConnectionRecords(connectorId: string): Promise<void> {
  const response = await request(`${PATH}/keep`, {
    body: JSON.stringify({ connectorId }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  if (!response.ok) throw new Error(`Could not save the choice (${response.status}).`);
}

export async function deleteRemovedConnectionRecords(connectorId: string): Promise<void> {
  const response = await request(`${PATH}/delete`, {
    body: JSON.stringify({ connectorId }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  if (!response.ok) throw new Error(`Could not delete the records (${response.status}).`);
}
