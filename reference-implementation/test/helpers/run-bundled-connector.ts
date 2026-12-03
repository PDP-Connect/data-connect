// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { launchBundledFixture, type RuntimeRunConnectorOptions, runConnector as run } from "../../runtime/index.ts";

type BundledConnectorOptions = Omit<RuntimeRunConnectorOptions, "withLaunchAuthority"> &
  Partial<Pick<RuntimeRunConnectorOptions, "withLaunchAuthority">>;

/**
 * `runConnector` for tests whose connector is a script in a temp directory: it
 * has no install record, so the launch needs no check. A test of the check
 * itself passes its own `withLaunchAuthority`.
 */
export function runConnector(opts: BundledConnectorOptions) {
  return run({ withLaunchAuthority: launchBundledFixture, ...opts });
}
