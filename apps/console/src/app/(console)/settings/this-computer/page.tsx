// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Metadata } from "next"
import { notFound } from "next/navigation"
import { ListPage } from "../../components/page-kinds.tsx"
import { RecordroomShellWithPalette } from "../../components/recordroom-shell-with-palette.tsx"
import { hasValidDesktopWindowProofCookie } from "../../lib/owner-credential-client.ts"
import { requireAdminConsolePage } from "../admin-page-guard.ts"
import { isInvitedPerson } from "../invited-person.ts"
import { isManagedDesktopHost, settingsPracticeFor } from "../settings-host.ts"
import { RowGroup } from "../../components/row.tsx"
import { DesktopSettingsPractice } from "../desktop-settings-practice.tsx"
import { DesktopSettingsSetting } from "../desktop-settings-setting.tsx"
import { QuitDesktop } from "../quit-desktop.tsx"
import { readRunningSyncs } from "../quit-desktop-actions.ts"

export const metadata: Metadata = { title: "This computer" }

const pagePath = "/settings/this-computer"

export default async function ThisComputerPage({ searchParams }: { searchParams?: Promise<{ demo?: string }> }) {
  const demo = (await searchParams)?.demo
  const practice = settingsPracticeFor(demo)
  if (!isManagedDesktopHost(practice)) notFound()

  const [inventory, inDesktopApp] = practice
    ? [practice.inventory, practice.inDesktopApp] as const
    : await Promise.all([requireAdminConsolePage(pagePath), hasValidDesktopWindowProofCookie()])
  if (!inDesktopApp || isInvitedPerson(inventory) || (!practice && !inventory.enabled)) notFound()

  const settingsHref = practice && demo ? `/settings?${new URLSearchParams({ demo })}` : "/settings"

  return (
    <RecordroomShellWithPalette>
      <ListPage title="This computer" trail={[{ href: settingsHref, label: "Settings" }, { label: "This computer" }]} intro="Control how DataConnect starts and runs on this computer.">
        <RowGroup label="Desktop settings">
          <QuitDesktop readRunning={readRunningSyncs} />
          {practice ? <DesktopSettingsPractice /> : <DesktopSettingsSetting />}
        </RowGroup>
      </ListPage>
    </RecordroomShellWithPalette>
  )
}
