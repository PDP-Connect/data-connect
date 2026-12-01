// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { applyAppReading } from "./app-reading.ts";
import { historyRange } from "../history/day-cut.ts";
import { readPersonOffset } from "../history/server-day.ts";
import { canonicalConnectorKey } from "pdpp-reference-implementation/connection-setup-plan";
import { listAppAccess, listAppHistory, listPendingApprovals } from "../lib/ref-client.ts";
import { isOwnerRecordKind, sourceRecordLabel } from "../lib/source-record-label.ts";
import { appSourceNamer, appSourceNames, groupGrantAccessByApp } from "./app-access.ts";
import { loadGrantConnectorManifests } from "./load-grant-connector-manifests.ts";
import { loadSourceNames } from "./load-source-names.ts";
export async function loadApps(demo?: string) {
  if (process.env.NODE_ENV !== "production" && demo) {
    const { buildAppPractice } = await import("./app-practice.ts");
    return { ...buildAppPractice(demo), connectorDetailsUnavailable: false };
  }
  const offset = await readPersonOffset();
  const [list, approvals, sourceNames, manifestRead, readingHistory] = await Promise.all([
    listAppAccess(),
    listPendingApprovals(),
    loadSourceNames(),
    loadGrantConnectorManifests(),
    listAppHistory(historyRange(offset)),
  ]);
  const { manifests, unavailable: connectorDetailsUnavailable } = manifestRead;
  const apps = groupGrantAccessByApp(list.data, Date.now(), approvals.data, sourceNames, {
    namePendingSource: appSourceNamer(manifests),
  });
  for (const app of apps) {
    for (const row of app.sourceAccess) {
      const connector = row.source.connector_id ?? row.source.id;
      const manifest = manifests.find(
        (item) => canonicalConnectorKey(item.connector_id) === canonicalConnectorKey(connector)
      );
      row.declaredSourceId = manifest?.source?.id;
      row.kindNames = row.kinds.filter(kind=>isOwnerRecordKind(kind,canonicalConnectorKey(connector))).map((name) => sourceRecordLabel(name, manifest?.streams));
    }
  }
  for (const app of apps) {
    app.sources = appSourceNames(app);
  }
  return { apps: apps.map(app => applyAppReading({...app, offset}, readingHistory.mode === "days" ? readingHistory.data : [])), approvals: approvals.data, connectorDetailsUnavailable, readingHistory };
}
