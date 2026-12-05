// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Startup timing names emitted by startServer and accepted by the test reporter. */
export const STARTUP_PROFILE_PHASE = {
  configAndLogger: "config_and_logger",
  storageOpenAndBootstrap: "storage_open_and_bootstrap",
  databaseSeedingAndOwnerAuth: "database_seeding_and_owner_auth",
  recoveryAndReconciliation: "recovery_and_reconciliation",
  serviceAndRegistrySetup: "service_and_registry_setup",
  asRouteRegistration: "as_route_registration",
  asListenerBind: "as_listener_bind",
  reachabilitySetup: "reachability_setup",
  rsRouteRegistration: "rs_route_registration",
  rsListenerBind: "rs_listener_bind",
  postListenerStartup: "post_listener_startup",
} as const;

/** Profiles emitted by test startup telemetry, including the no-profile fallback. */
export const STARTUP_TEST_PROFILE_NAMES = ["memory-default", "postgres", "unknown"] as const;

export type StartupTestProfileName = (typeof STARTUP_TEST_PROFILE_NAMES)[number];

export function startupTestProfileName(profile: string | undefined): StartupTestProfileName {
  return STARTUP_TEST_PROFILE_NAMES.find((name) => name === profile) ?? "unknown";
}
