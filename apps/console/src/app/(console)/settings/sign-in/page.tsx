// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { Metadata } from "next"
import { ThingPage } from "../../components/page-kinds.tsx"
import { RowGroup } from "../../components/row.tsx"
import { RecordroomShellWithPalette } from "../../components/recordroom-shell-with-palette.tsx"
import { hasValidLocalOwnerCredentialRevealProofCookie } from "../../lib/owner-credential-client.ts"
import { loadOwnerPasswordSet, loadOwnerPasswordSource } from "../owner-password-data.ts"
import { OwnerPasswordSetting } from "../owner-password-setting.tsx"
import { loadOwnerSessionInventory } from "../owner-sessions-data.ts"
import { isManagedDesktopHost, settingsPracticeFor } from "../settings-host.ts"
import { SignedInSessions } from "../signed-in-sessions.tsx"
import { settingsTrail } from "../settings-trail.ts"

export const metadata: Metadata = { title: "Password and sign-in" }

export default async function SignInPage({ searchParams }: { searchParams?: Promise<{ demo?: string }> }) {
  const practice = settingsPracticeFor((await searchParams)?.demo)
  const managedDesktop = isManagedDesktopHost(practice)
  const [hasLocalRevealProof, ownerSessions, ownerPasswordSource, ownerPasswordSet] =
    practice ? [practice.revealProof, practice.inventory, practice.passwordSource, practice.passwordSet] as const : await Promise.all([
      hasValidLocalOwnerCredentialRevealProofCookie(),
      loadOwnerSessionInventory(),
      loadOwnerPasswordSource(),
      loadOwnerPasswordSet(),
    ])
  return (
    <RecordroomShellWithPalette>
      <ThingPage title="Password and sign-in" trail={settingsTrail("Password and sign-in")}>
        {ownerPasswordSource ? (
          <RowGroup id="owner-password" label="Password">
            <OwnerPasswordSetting
              canReveal={ownerPasswordSource === "desktop" && hasLocalRevealProof}
              managedDesktop={managedDesktop}
              passwordSet={ownerPasswordSet}
              practice={!!practice}
              source={ownerPasswordSource}
            />
          </RowGroup>
        ) : null}
        {ownerSessions.enabled ? (
          <RowGroup label="Where you’re signed in">
            <SignedInSessions practice={!!practice} sessions={ownerSessions.sessions} />
          </RowGroup>
        ) : null}
      </ThingPage>
    </RecordroomShellWithPalette>
  )
}
