// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { Metadata } from "next"
import { TaskPage } from "../../components/page-kinds.tsx"
import { RecordroomShellWithPalette } from "../../components/recordroom-shell-with-palette.tsx"
import { getProductIdentity } from "../../lib/product-identity.ts"
import { desktopRestartOffer } from "../desktop-restart.ts"
import { RemoteAccessPractice } from "../remote-access-practice.tsx"
import { RemoteAccessSetting } from "../remote-access-setting.tsx"
import { ServerRemoteAccess } from "../server-remote-access.tsx"
import { isManagedDesktopHost, settingsPracticeFor } from "../settings-host.ts"
import { loadSettingsSummary } from "../settings-summary-data.ts"
import { settingsTrail } from "../settings-trail.ts"

export const metadata: Metadata = { title: "Remote access" }

export default async function RemoteAccessPage({ searchParams }: { searchParams?: Promise<{ demo?: string }> }) {
  const practice = settingsPracticeFor((await searchParams)?.demo)
  const identity = getProductIdentity()
  const managed = isManagedDesktopHost(practice)
  const address = managed ? null : practice ? practice.publicAddress : (await loadSettingsSummary()).publicAddress
  return (
    <RecordroomShellWithPalette>
      {!managed ? (
        <TaskPage id="remote-access" title="Remote access" trail={settingsTrail("Remote access")}>
          <ServerRemoteAccess address={address} />
        </TaskPage>
      ) : practice ? (
        <RemoteAccessPractice appVersion={identity.version} frame={{ title: "Remote access", trail: settingsTrail("Remote access") }} name={practice.name} />
      ) : (
        <RemoteAccessSetting appVersion={identity.version} restart={desktopRestartOffer()} frame={{ title: "Remote access", trail: settingsTrail("Remote access") }} />
      )}
    </RecordroomShellWithPalette>
  )
}
