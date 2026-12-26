// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { Metadata } from "next"
import { notFound } from "next/navigation"
import { ThingPage } from "../../components/page-kinds.tsx"
import { RecordroomShellWithPalette } from "../../components/recordroom-shell-with-palette.tsx"
import { hasValidDesktopWindowProofCookie } from "../../lib/owner-credential-client.ts"
import { requireAdminConsolePage } from "../admin-page-guard.ts"
import { DesktopSettingsPractice } from "../desktop-settings-practice.tsx"
import { DesktopSettingsSetting } from "../desktop-settings-setting.tsx"
import { loadEarlierVersionData } from "../earlier-version-data.ts"
import { EarlierVersionNotice } from "../earlier-version-notice.tsx"
import { QuitDesktop } from "../quit-desktop.tsx"
import { readRunningSyncs } from "../quit-desktop-actions.ts"
import { isManagedDesktopHost, settingsPracticeFor } from "../settings-host.ts"
import { settingsTrail } from "../settings-trail.ts"

export const metadata: Metadata = { title: "This computer" }

/** How DataConnect starts on the computer that runs it; only the desktop app on a managed host has it. */
export default async function ThisComputerPage({ searchParams }: { searchParams?: Promise<{ demo?: string }> }) {
  const practice = settingsPracticeFor((await searchParams)?.demo)
  if (!practice) {
    await requireAdminConsolePage("/settings/this-computer")
    if (!isManagedDesktopHost(null) || !(await hasValidDesktopWindowProofCookie())) notFound()
  }
  const earlierVersionFolders = practice ? [] : await loadEarlierVersionData()
  return (
    <RecordroomShellWithPalette>
      <ThingPage title="This computer" trail={settingsTrail("This computer")}>
        <EarlierVersionNotice folders={earlierVersionFolders} />
        <QuitDesktop readRunning={readRunningSyncs} />
        {practice ? <DesktopSettingsPractice /> : <DesktopSettingsSetting />}
      </ThingPage>
    </RecordroomShellWithPalette>
  )
}
