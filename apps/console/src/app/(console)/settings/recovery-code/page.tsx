// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { Metadata } from "next"
import { notFound } from "next/navigation"
import { ThingPage } from "../../components/page-kinds.tsx"
import { RecordroomShellWithPalette } from "../../components/recordroom-shell-with-palette.tsx"
import { hasValidDesktopWindowProofCookie } from "../../lib/owner-credential-client.ts"
import { requireAdminConsolePage } from "../admin-page-guard.ts"
import { loadOwnerPasswordState } from "../owner-password-data.ts"
import { RecoveryKeySetting } from "../recovery-key-setting.tsx"
import { isManagedDesktopHost, settingsPracticeFor } from "../settings-host.ts"
import { settingsTrail } from "../settings-trail.ts"

export const metadata: Metadata = { title: "Recovery code" }

/** The recovery code for this computer; only the desktop app on a managed host has it. */
export default async function RecoveryCodePage({ searchParams }: { searchParams?: Promise<{ demo?: string }> }) {
  const practice = settingsPracticeFor((await searchParams)?.demo)
  const state = practice ? { source: practice.passwordSource, severalPeople: false } : await (async () => {
    await requireAdminConsolePage("/settings/recovery-code")
    if (!isManagedDesktopHost(null) || !(await hasValidDesktopWindowProofCookie())) notFound()
    return loadOwnerPasswordState()
  })()
  return (
    <RecordroomShellWithPalette>
      <ThingPage title="Recovery code" trail={settingsTrail("Recovery code")}>
        {practice
          ? <RecoveryKeySetting passwordSource={state?.source} practice practiceState={practice.recoveryState} />
          : <RecoveryKeySetting passwordSource={state?.source} severalPeople={state?.severalPeople === true} />}
      </ThingPage>
    </RecordroomShellWithPalette>
  )
}
