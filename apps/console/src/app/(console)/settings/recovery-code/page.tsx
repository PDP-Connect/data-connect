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
import { loadOwnerPasswordState } from "../owner-password-data.ts"
import { RecoveryKeySetting } from "../recovery-key-setting.tsx"

export const metadata: Metadata = { title: "Recovery code" }

const pagePath = "/settings/recovery-code"

export default async function RecoveryCodePage({ searchParams }: { searchParams?: Promise<{ demo?: string }> }) {
  const demo = (await searchParams)?.demo
  const practice = settingsPracticeFor(demo)
  if (!isManagedDesktopHost(practice)) notFound()

  const [inventory, inDesktopApp] = practice
    ? [practice.inventory, practice.inDesktopApp] as const
    : await Promise.all([requireAdminConsolePage(pagePath), hasValidDesktopWindowProofCookie()])
  if (!inDesktopApp || isInvitedPerson(inventory) || (!practice && !inventory.enabled)) notFound()

  const settingsHref = practice && demo ? `/settings?${new URLSearchParams({ demo })}` : "/settings"
  const passwordState = practice
    ? { source: practice.passwordSource, severalPeople: false }
    : await loadOwnerPasswordState()

  return (
    <RecordroomShellWithPalette>
      <ListPage title="Recovery code" trail={[{ href: settingsHref, label: "Settings" }, { label: "Recovery code" }]}>
        {practice
          ? <RecoveryKeySetting passwordSource={passwordState?.source} practice practiceState={practice.recoveryState} />
          : <RecoveryKeySetting passwordSource={passwordState?.source} severalPeople={passwordState?.severalPeople === true} />}
      </ListPage>
    </RecordroomShellWithPalette>
  )
}
