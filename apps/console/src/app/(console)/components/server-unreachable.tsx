// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { getRsInternalUrl } from "../lib/owner-token.ts";
import { preparingRecordsNote, referenceIsStarting } from "../lib/reference-ready.ts";
import { desktopRestartOffer } from "../settings/desktop-restart.ts";
import { isManagedDesktopHost } from "../settings/settings-host.ts";
import { getProductIdentity } from "../lib/product-identity.ts";
import { ServerStarting } from "./server-starting.tsx";
import { ServerUnreachableView } from "./server-unreachable-view.tsx";

export function ServerUnreachable() {
  if (referenceIsStarting()) return <ServerStarting note={preparingRecordsNote()} />;
  const desktop = isManagedDesktopHost(null);
  const restart = desktopRestartOffer();
  return (
    <ServerUnreachableView
      appVersion={getProductIdentity().version}
      desktop={desktop}
      launchId={restart.launchId}
      restartViaNavigation={restart.viaNavigation}
      url={desktop ? "" : getRsInternalUrl()}
    />
  );
}
