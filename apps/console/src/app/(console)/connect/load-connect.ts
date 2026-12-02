// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { AppAccess } from "../grants/app-access.ts";
import { loadSourceNames } from "../grants/load-source-names.ts";
import { rethrowControlFlow } from "../lib/control-flow.ts";
import { liveDashboardDataSource } from "../lib/data-source.ts";
import { selectedAssistant } from "./assistants.ts";
import { approvedFromWait, type ConnectSource, connectedRecordKinds, connectionApps, waitedClientIds } from "./connect-status.ts";
import { loadAppsForConnect } from "./load-connect-status.ts";
import { loadServerAddress } from "./load-server-address.ts";
import { mcpEndpoint } from "./remote-access.ts";
import type { ServerAddress } from "./server-address.ts";

export interface ConnectModel {
  apps: AppAccess[];
  approvedGrantIds?: string[];
  moreApprovals?: number;
  heldKinds: string[];
  heldSources: ConnectSource[];
  readFailed: boolean;
  serverAddress: ServerAddress;
  /** Set by the live status read when the owner's session has ended. */
  signedOut?: boolean;
  /** Undefined when the source inventory was not loaded; `{}` when it loaded and is empty. */
  sourceNames?: Record<string, string>;
  /** Client ids of requests this page has seen waiting. */
  waited: string[];
}

export async function loadConnect(demo?: string, appId?: string, requestId?: string): Promise<ConnectModel> {
  const practice = process.env.NODE_ENV !== "production" && Boolean(demo);
  const address = "https://data.northwind.example";
  const addressRead = practice
    ? Promise.resolve<ServerAddress>(demo === "local" ? { kind: "unknown" } : { kind: "public", address, mcpUrl: mcpEndpoint(address) })
    : loadServerAddress();
  const empty: Omit<ConnectModel, "serverAddress"> = { apps: [], readFailed: false, heldKinds: [], heldSources: [], waited: [] };
  const assistant = selectedAssistant(appId);
  if (!assistant) {
    return { ...empty, serverAddress: await addressRead };
  }
  if (practice) {
    const { buildAppPractice } = await import("../grants/app-practice.ts");
    return { ...empty, serverAddress: await addressRead, apps: buildAppPractice(demo === "empty" || demo === "local" ? "empty" : demo || "empty").apps };
  }
  try {
    const [status, names, sources, serverAddress] = await Promise.all([
      loadAppsForConnect(assistant.id, requestId),
      loadSourceNames(),
      liveDashboardDataSource.listConnectorSummaries({ limit: 12, includeFleetHealth: false }),
      addressRead,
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
      serverAddress,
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
    return { ...empty, serverAddress: await addressRead, readFailed: true };
  }
}
