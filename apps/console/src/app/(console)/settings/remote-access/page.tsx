// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { Metadata } from "next"
import { requireAdminConsolePage } from "../admin-page-guard.ts"
import { TaskPage } from "../../components/page-kinds.tsx"
import { RecordroomShellWithPalette } from "../../components/recordroom-shell-with-palette.tsx"
import { loadServerAddress } from "../../connect/load-server-address.ts"
import { mcpEndpoint } from "../../connect/remote-access.ts"
import type { ServerAddress } from "../../connect/server-address.ts"
import { getProductIdentity } from "../../lib/product-identity.ts"
import { desktopRestartOffer } from "../desktop-restart.ts"
import { RemoteAccessPractice } from "../remote-access-practice.tsx"
import { RemoteAccessSetting } from "../remote-access-setting.tsx"
import { ServerRemoteAccess } from "../server-remote-access.tsx"
import { isManagedDesktopHost, settingsPracticeFor } from "../settings-host.ts"
import { settingsTrail } from "../settings-trail.ts"

export const metadata: Metadata = { title: "Remote access" }

export default async function RemoteAccessPage({ searchParams }: { searchParams?: Promise<{ demo?: string }> }) {
  const practice = settingsPracticeFor((await searchParams)?.demo)
  if (!practice) await requireAdminConsolePage("/settings/remote-access")
  const identity = getProductIdentity()
  const managed = isManagedDesktopHost(practice)
  if (!managed) {
    const serverAddress: ServerAddress = practice
      ? practice.publicAddress ? { kind: "public", address: practice.publicAddress, mcpUrl: mcpEndpoint(practice.publicAddress) } : { kind: "unknown" }
      : await loadServerAddress();
    return (
      <RecordroomShellWithPalette>
        <TaskPage id="remote-access" title="Remote access" trail={settingsTrail("Remote access")}>
          <ServerRemoteAccess serverAddress={serverAddress} />
        </TaskPage>
      </RecordroomShellWithPalette>
    );
  }
  return (
    <RecordroomShellWithPalette>
      {practice ? (
        <RemoteAccessPractice appVersion={identity.version} frame={{ title: "Remote access", trail: settingsTrail("Remote access") }} name={practice.name} />
      ) : (
        <RemoteAccessSetting appVersion={identity.version} restart={desktopRestartOffer()} frame={{ title: "Remote access", trail: settingsTrail("Remote access") }} />
      )}
    </RecordroomShellWithPalette>
  )
}
