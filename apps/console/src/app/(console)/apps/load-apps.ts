// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { grantedKindLimits } from "../../../components/consent-screen/limit-summary.ts";
import { isConnectRequestId } from "../lib/connect-request-id.ts";
import { unstable_rethrow } from "next/navigation";
import { applyAppReading } from "./app-reading.ts";
import { historyRange, personOffset, personOffsetAt } from "../history/day-cut.ts";
import { readReportedPersonClock } from "../history/server-day.ts";
import { canonicalConnectorKey } from "pdpp-reference-implementation/connection-setup-plan";
import { type AppAccess, findApprovalOutcome, listAppAccess, listAppLastReads, listPendingApprovals, type ListResponse, type PendingApproval } from "../lib/ref-client.ts";
import { isOwnerRecordKind, sourceRecordLabel } from "../lib/source-record-label.ts";
import { appSourceNamer, appSourceNames, groupGrantAccessByApp, pendingApprovalAppName } from "./app-access.ts";
import { loadGrantConnectorManifests } from "./load-grant-connector-manifests.ts";
import { loadSourceInventory } from "./load-source-names.ts";
export async function loadRefusedApp(approvalId: string | undefined) {
  if (!isConnectRequestId(approvalId)) return null;
  try {
    const outcome = await findApprovalOutcome(approvalId);
    if (outcome?.state !== "refused") return null;
    const refusedByOwner = outcome.refusedByOwner === true;
    return {
      approvalId,
      name: pendingApprovalAppName(outcome.name, refusedByOwner ? "this app" : "This app"),
      refusedByOwner,
    };
  } catch (error) {
    unstable_rethrow(error);
    return null;
  }
}

/** A caller that already started these two reads passes them in, so one load makes each read once. */
export interface LoadAppsReads {
  appAccess?: Promise<ListResponse<AppAccess>>;
  approvals?: Promise<ListResponse<PendingApproval>>;
}

export async function loadApps(demo?: string, reads: LoadAppsReads = {}) {
  if (process.env.NODE_ENV !== "production" && demo) {
    const { buildAppPractice } = await import("./app-practice.ts");
    return { ...buildAppPractice(demo), clock: null, connectorDetailsUnavailable: false, now: Date.now(), sourceNames: new Map<string, string>() };
  }
  const clock = await readReportedPersonClock();
  // One instant for the whole projection: which reads happened, the person's day, and the reading overlay.
  const now = Date.now();
  const offset = clock ? personOffsetAt(now, clock) : personOffset(undefined);
  const [list, approvals, sourceInventory, manifestRead, lastReads] = await Promise.all([
    reads.appAccess ?? listAppAccess(),
    reads.approvals ?? listPendingApprovals(),
    loadSourceInventory(),
    loadGrantConnectorManifests(),
    listAppLastReads({ ...historyRange(offset), as_of: new Date(now).toISOString() }),
  ]);
  const { manifests, unavailable: connectorDetailsUnavailable } = manifestRead;
  const sourceNames = sourceInventory.names;
  const apps = groupGrantAccessByApp(list.data, now, approvals.data, sourceNames, {
    archivedSources: sourceInventory.archived,
    namePendingSource: appSourceNamer(manifests),
  });
  for (const app of apps) {
    for (const row of app.sourceAccess) {
      const connector = row.source.connector_id ?? row.source.id;
      const manifest = manifests.find(
        (item) => canonicalConnectorKey(item.connector_id) === canonicalConnectorKey(connector)
      );
      row.declaredSourceId = manifest?.source?.id;
      const kinds = row.kinds.filter(kind=>isOwnerRecordKind(kind, manifest?.streams));
      row.kindNames = kinds.map((name) => sourceRecordLabel(name, manifest?.streams));
      row.limitedKinds = kinds.flatMap((kind) => {
        const limits = grantedKindLimits(row.kind_limits?.[kind], manifest?.streams?.find((stream) => stream.name === kind));
        return limits.length ? [{ name: sourceRecordLabel(kind, manifest?.streams), limits }] : [];
      });
    }
  }
  for (const app of apps) {
    // A waiting request has no access rows yet. Its source was named above, from the connector's own details.
    if (app.state !== "waiting") app.sources = appSourceNames(app);
  }
  return { apps: apps.map(app => applyAppReading({...app, offset}, lastReads, now)), approvals: approvals.data, clock, connectorDetailsUnavailable, now, sourceNames };
}
