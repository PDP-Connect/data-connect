// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { GozarOptions } from "@tnunamak/gozar";
import { ReachabilityError } from "./approvals.ts";
import { RemoteAccessRoute } from "./remote-access-route.ts";
import { bundledRuntimeModules } from "./runtime-modules.ts";

// Actual controller-incarnation identity comes from the trusted supervisor.
// Do not call this with a cached app/factory boot ID after controller replacement.
export async function createRemoteAccessRoute(
  options: GozarOptions & { forwardHome: string },
  host: ConstructorParameters<typeof RemoteAccessRoute>[1]
): Promise<RemoteAccessRoute> {
  const { createGozar } = await import("@tnunamak/gozar");
  if (!(options.identity && options.secretBackend && options.hostCapabilities)) {
    throw new ReachabilityError("host_configuration_required");
  }
  let route: RemoteAccessRoute | null = null;
  const library = createGozar({
    ...options,
    runtimeModules: { ...bundledRuntimeModules(), ...options.runtimeModules },
    acknowledgeOrigin: async (request) => {
      if (!route) throw new ReachabilityError("origin_acknowledgment_scope_mismatch");
      return route.acknowledgeOrigin(request);
    },
    originAckTimeoutMs: 10_000,
  });
  if (typeof library.forward?.start !== "function" || typeof library.plan !== "function" ||
      typeof library.plan.diagnostics !== "function" || typeof library.settle !== "function" || typeof library.exposure !== "function") {
    throw new ReachabilityError("embedding_contract_unavailable");
  }
  route = new RemoteAccessRoute(library, host);
  return route;
}
