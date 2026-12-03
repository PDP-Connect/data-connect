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

/**
 * Every waiting request and every reading app. The assistant chosen on the page picks instructions only.
 * `sourceNames` is undefined only when the source inventory was not loaded; a loaded empty inventory is `{}`.
 */
export function connectionApps(status: ConnectStatus, sourceNames?: Record<string, string>): AppAccess[] {
  if (!selectedAssistant(status.appId)) {
    return [];
  }
  const inventory = sourceNames ? new Map(Object.entries(sourceNames)) : undefined;
  return groupGrantAccessByApp(status.access, Date.now(), status.approvals, inventory)
    .map((app) => (app.pendingId ? {
      ...app,
      ...status.approvalClients[app.pendingId],
      name: status.approvalNames[app.pendingId] || app.name,
    } : app))
    .filter((app) => app.state === "reading" || app.state === "waiting")
    .sort((a, b) => (b.since || "").localeCompare(a.since || ""));
}

/** Client ids of every request this page has seen waiting, kept from one poll to the next. */
export function waitedClientIds(waited: readonly string[], apps: AppAccess[]): string[] {
  const seen = apps.filter((app) => app.state === "waiting").flatMap((app) => app.clientIds);
  return [...new Set([...waited, ...seen])];
}

/**
 * Reading apps whose request was seen waiting, or whose grant appeared since the prior read.
 * A name never decides this; a new grant need not belong to a request seen on this page.
 */
export function approvedFromWait(apps: AppAccess[], waited: readonly string[], priorGrantIds?: readonly string[]): AppAccess[] {
  const stillWaiting = new Set(apps.filter((app) => app.state === "waiting").flatMap((app) => app.clientIds));
  return apps.filter(
    (app) =>
      app.state === "reading" && (app.clientIds.some((id) => waited.includes(id) && !stillWaiting.has(id)) ||
        (priorGrantIds !== undefined && app.clientIds.some((id) => !stillWaiting.has(id)) && app.grantIds.some((id) => !priorGrantIds.includes(id))))
  );
}

/** Record kinds the first approved app can read, from the apps `approvedFromWait` returns. */
export function connectedRecordKinds(apps: AppAccess[], sources: ConnectSource[]): string[] {
  const app = apps[0];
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
