// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { AppAccess } from "../grants/app-access.ts";
import { loadSourceNames } from "../grants/load-source-names.ts";
import { rethrowControlFlow } from "../lib/control-flow.ts";
import { liveDashboardDataSource } from "../lib/data-source.ts";
import { getReferencePublicOrigin } from "../lib/owner-token.ts";
import { selectedAssistant } from "./assistants.ts";
import { approvedFromWait, type ConnectSource, connectedRecordKinds, connectionApps, waitedClientIds } from "./connect-status.ts";
import { loadAppsForConnect } from "./load-connect-status.ts";
import type { ServerAddress } from "./server-address.ts";

export interface ConnectModel {
  apps: AppAccess[];
  approvedGrantIds?: string[];
  moreApprovals?: number;
  heldKinds: string[];
  heldSources: ConnectSource[];
  origin: string;
  readFailed: boolean;
  serverAddress?: ServerAddress | undefined;
  /** Set by the live status read when the owner's session has ended. */
  signedOut?: boolean;
  /** Undefined when the source inventory was not loaded; `{}` when it loaded and is empty. */
  sourceNames?: Record<string, string>;
  /** Client ids of requests this page has seen waiting. */
  waited: string[];
}

export async function loadConnect(demo?: string, appId?: string, requestId?: string): Promise<ConnectModel> {
  const practice = process.env.NODE_ENV !== "production" && Boolean(demo);
  let origin: string;
  if (practice) {
    origin = demo === "local" ? "http://192.168.1.50:8080" : "https://data.northwind.example";
  } else {
    origin = await getReferencePublicOrigin();
  }
  const empty: ConnectModel = { origin, apps: [], readFailed: false, heldKinds: [], heldSources: [], waited: [] };
  const assistant = selectedAssistant(appId);
  if (!assistant) {
    return empty;
  }
  if (practice) {
    const { buildAppPractice } = await import("../grants/app-practice.ts");
    return { ...empty, apps: buildAppPractice(demo === "empty" || demo === "local" ? "empty" : demo || "empty").apps };
  }
  try {
    const [status, names, sources] = await Promise.all([
      loadAppsForConnect(assistant.id, requestId),
      loadSourceNames(),
      liveDashboardDataSource.listConnectorSummaries({ limit: 12, includeFleetHealth: false }),
    ]);
    const sourceNames = Object.fromEntries(names);
    const apps = connectionApps(status, sourceNames);
    const heldSources = sources.data.map(({ connection_id, connector_id, stream_records }) => ({
      connection_id,
      connector_id,
      stream_records,
    }));
    const waited = waitedClientIds([], apps);
    return {
      origin,
      apps,
      waited,
      moreApprovals: status.moreApprovals,
      sourceNames,
      heldSources,
      readFailed: false,
      heldKinds: connectedRecordKinds(approvedFromWait(apps, waited), heldSources),
    };
  } catch (error) {
    rethrowControlFlow(error);
    return { ...empty, readFailed: true };
  }
}
