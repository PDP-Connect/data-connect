// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { type AppAccess, groupGrantAccessByApp } from "../grants/app-access.ts";
import type { PendingApproval, RefConnectorSummary, AppAccess as RegisteredApp } from "../lib/ref-client.ts";
import { sourceStreamRecordCount } from "../lib/source-record-count.ts";
import { selectedAssistant } from "./assistants.ts";

export interface ConnectStatus {
  access: RegisteredApp[];
  appId: string;
  approvalClients: Record<string, Pick<AppAccess, "place" | "verified">>;
  approvalNames: Record<string, string>;
  approvals: PendingApproval[];
  moreApprovals?: number;
}

export type ConnectSource = Pick<RefConnectorSummary, "connection_id" | "connector_id" | "stream_records">;

export function connectionApps(status: ConnectStatus, sourceNames: Record<string, string> = {}): AppAccess[] {
  const assistant = selectedAssistant(status.appId);
  if (!assistant) {
    return [];
  }
  return groupGrantAccessByApp(status.access, Date.now(), status.approvals, new Map(Object.entries(sourceNames)))
    .map((app) => (app.pendingId ? {
      ...app,
      ...status.approvalClients[app.pendingId],
      name: status.approvalNames[app.pendingId] || app.name,
    } : app))
    .filter(
      (app) =>
        app.name.toLowerCase() === assistant.name.toLowerCase() && (app.state === "reading" || app.state === "waiting")
    )
    .sort((a, b) => (b.since || "").localeCompare(a.since || ""));
}

export function connectedRecordKinds(apps: AppAccess[], sources: ConnectSource[]): string[] {
  const app = apps.find((item) => item.state === "reading" && item.verified);
  const heldKinds = new Set<string>();
  if (!app) {
    return [];
  }
  for (const source of sources) {
    for (const kind of source.stream_records ?? []) {
      if ((sourceStreamRecordCount(kind) ?? 0) <= 0) {
        continue;
      }
      if (
        app.sourceAccess.some(
          (access) =>
            access.in_force &&
            access.kinds.includes(kind.stream) &&
            (access.source.connection_id === source.connection_id ||
              access.connection_ids?.includes(source.connection_id) ||
              (access.all_accounts && access.source.connector_id === source.connector_id))
        )
      ) {
        heldKinds.add(kind.stream);
      }
    }
  }
  return [...heldKinds];
}
