// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { getRsInternalUrl } from "../lib/owner-token.ts";
import { isManagedDesktopHost } from "../settings/settings-host.ts";
import { getProductIdentity } from "../lib/product-identity.ts";
import { ServerUnreachableView } from "./server-unreachable-view.tsx";

export function ServerUnreachable() {
  const desktop = isManagedDesktopHost(null);
  return (
    <ServerUnreachableView
      appVersion={getProductIdentity().version}
      desktop={desktop}
      launchId={process.env.PDPP_DESKTOP_LAUNCH_ID ?? ""}
      restartViaNavigation={process.env.PDPP_DESKTOP_RESTART_VIA_NAVIGATION === "1"}
      url={desktop ? "" : getRsInternalUrl()}
    />
  );
}
