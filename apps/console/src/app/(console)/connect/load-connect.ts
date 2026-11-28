// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { AppAccess } from "../grants/app-access.ts";
import { getPendingApprovalReview } from "../lib/ref-client.ts";
import { rethrowControlFlow } from "../lib/control-flow.ts";
import { getReferencePublicOrigin } from "../lib/owner-token.ts";
import { liveDashboardDataSource } from "../lib/data-source.ts";
import { selectedAssistant } from "./assistants.ts";
import { sourceStreamRecordCount } from "../lib/source-record-count.ts";
import { loadApps } from "../grants/load-apps.ts";
export async function loadConnect(demo?: string, appId?: string) {
  const practice = process.env.NODE_ENV !== "production" && Boolean(demo);
  const [origin, result] = await Promise.all([
    practice
      ? Promise.resolve(demo === "local" ? "http://192.168.1.50:8080" : "https://data.northwind.example")
      : getReferencePublicOrigin(),
    loadApps(practice ? (demo === "empty" || demo === "local" ? "empty" : demo) : undefined)
      .then((result) => ({ apps: result.apps, readFailed: false }))
      .catch((error) => {
        rethrowControlFlow(error);
        return { apps: [] as AppAccess[], readFailed: true };
      }),
  ]);
  // The pending list has no client display name on a first connection. Read the reviewed
  // request, rather than infer an assistant from an untrusted client-id hostname.
  await Promise.all(
    (practice ? [] : result.apps)
      .filter((app) => app.state === "waiting" && app.pendingId)
      .slice(0, 12)
      .map(async (app) => {
        try {
          const review = await getPendingApprovalReview(app.pendingId!);
          if (review.kind === "consent")
            app.name = review.approval_review.client.client_display?.name?.trim() || app.name;
        } catch (error) {
          rethrowControlFlow(error);
          result.readFailed = true;
        }
      })
  );
  const selected = selectedAssistant(appId);
  const app = result.apps.find(
    (item) => item.state === "reading" && item.name.toLowerCase() === selected?.name.toLowerCase()
  );
  const heldKinds = new Set<string>();
  if (app && !practice) {
    const sources = await liveDashboardDataSource
      .listConnectorSummaries({ limit: 12, includeFleetHealth: false })
      .catch((error) => {
        rethrowControlFlow(error);
        return { data: [] };
      });
    for (const source of sources.data)
      for (const kind of source.stream_records ?? []) {
        if ((sourceStreamRecordCount(kind) ?? 0) <= 0) continue;
        if (
          app.sourceAccess.some(
            (access) =>
              access.in_force &&
              access.kinds.includes(kind.stream) &&
              (access.source.connection_id === source.connection_id ||
                access.connection_ids?.includes(source.connection_id) ||
                (access.all_accounts && access.source.connector_id === source.connector_id))
          )
        )
          heldKinds.add(kind.stream);
      }
  }
  return {
    origin,
    readFailed: result.readFailed,
    heldKinds: [...heldKinds],
    apps: result.apps
      .filter((app) => app.state === "reading" || app.state === "waiting")
      .sort((a, b) => (b.since || "").localeCompare(a.since || "")),
  };
}
