// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { GozarOptions as EmbeddingFactoryOptions } from "@tnunamak/gozar";

type EmbeddingApi = ReturnType<typeof import("@tnunamak/gozar").createGozar>;

import { bundledRuntimeModules } from "./runtime-modules.ts";
import { ReachabilityError } from "./approvals.ts";
import { type HostPolicy, ReachabilityService } from "./service.ts";
import { StayOn, stayIntentFile } from "./stay-on.ts";

// Actual controller-incarnation identity comes from the trusted supervisor.
// Do not call this with a cached app/factory boot ID after controller replacement.
export async function createReachabilityService(
  options: EmbeddingFactoryOptions,
  host: Omit<HostPolicy, "identity" | "hostCapabilities" | "stayOn"> & {
    /** Where the owner's "stay on" choice is saved. Given: a carried way comes back after a restart (stay-on.ts). */
    stayOnStateDir?: string;
  }
): Promise<ReachabilityService> {
  const { createGozar } = await import("@tnunamak/gozar");
  if (!(options.identity && options.secretBackend && options.hostCapabilities)) {
    throw new ReachabilityError("host_configuration_required");
  }
  let service: ReachabilityService;
  const { stayOnStateDir, ...policy } = host;
  const api = createGozar({
    ...options,
    // The library's managed run keeps its own state in the same home as every other route.
    ...(stayOnStateDir ? { forwardHome: host.query.home } : {}),
    runtimeModules: { ...bundledRuntimeModules(), ...options.runtimeModules },
    acknowledgeOrigin: async (request) => service.acknowledgeOrigin(request),
    originAckTimeoutMs: 10_000,
  });
  const methods: (keyof EmbeddingApi)[] = [
    "listRoutes",
    "listProviders",
    "beginConfigurationDraft",
    "readConfigurationDraft",
    "commitConfigurationDraft",
    "discardConfigurationDraft",
    "discardEarlierConfigurationDraft",
    "clearConfigurationInput",
    "storeSecret",
    "discardSecret",
    "runSetupAction",
    "readSetupOperation",
    "cancelSetupOperation",
    "reviewRouteConsent",
    "approveRouteConsent",
    "catalogRoutes",
    "expose",
    "ensureRoute",
    "routeStatus",
    "closeRoute",
    "watchRoutes",
  ];
  if (methods.some((method) => typeof api[method] !== "function") || (stayOnStateDir && typeof api.forward !== "function")) {
    throw new ReachabilityError("embedding_contract_unavailable");
  }
  const currentTarget = host.currentTarget;
  const stayOn = stayOnStateDir && currentTarget
    ? new StayOn({ api, home: host.query.home, intents: stayIntentFile(stayOnStateDir), currentTarget })
    : undefined;
  service = new ReachabilityService(api, {
    ...policy,
    ...(stayOn ? { stayOn } : {}),
    hostCapabilities: options.hostCapabilities,
    identity: options.identity,
  });
  return service;
}
