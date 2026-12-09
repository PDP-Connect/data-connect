// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { Metadata } from "next"
import { ThingPage } from "../../components/page-kinds.tsx"
import { RowGroup } from "../../components/row.tsx"
import { RecordroomShellWithPalette } from "../../components/recordroom-shell-with-palette.tsx"
import { hasValidLocalOwnerCredentialRevealProofCookie } from "../../lib/owner-credential-client.ts"
import { loadOwnerPasswordSet, loadOwnerPasswordState } from "../owner-password-data.ts"
import { passwordHasControl } from "../owner-password-control.ts"
import { OwnerPasswordSetting } from "../owner-password-setting.tsx"
import { loadOwnerSessionInventory } from "../owner-sessions-data.ts"
import { settingsPracticeFor } from "../settings-host.ts"
import { SignedInSessions } from "../signed-in-sessions.tsx"
import { settingsTrail } from "../settings-trail.ts"

export const metadata: Metadata = { title: "Password and sign-in" }

export default async function SignInPage({ searchParams }: { searchParams?: Promise<{ demo?: string }> }) {
  const practice = settingsPracticeFor((await searchParams)?.demo)
  const [hasLocalRevealProof, ownerSessions, ownerPasswordState, ownerPasswordSet] =
    practice
      ? [practice.revealProof, practice.inventory, { source: practice.passwordSource, isAdmin: true, credentialRevealPeopleAllowed: true }, practice.passwordSet] as const
      : await Promise.all([
          hasValidLocalOwnerCredentialRevealProofCookie(),
          loadOwnerSessionInventory(),
          loadOwnerPasswordState(),
          loadOwnerPasswordSet(),
        ])
  const ownerPasswordSource = ownerPasswordState.source
  const canReveal = ownerPasswordState.isAdmin && ownerPasswordSource === "desktop" && hasLocalRevealProof
  // With nothing to press, the password is one sentence of the page, not a group headed "Password".
  const passwordLabel = ownerPasswordSource && passwordHasControl({
    canReveal,
    credentialRevealPeopleAllowed: ownerPasswordState.credentialRevealPeopleAllowed,
    source: ownerPasswordSource,
  }) ? "Password" : undefined
  return (
    <RecordroomShellWithPalette>
      <ThingPage title="Password and sign-in" trail={settingsTrail("Password and sign-in")}>
        {ownerPasswordSource ? (
          <RowGroup id="owner-password" label={passwordLabel}>
            <OwnerPasswordSetting
              canReveal={canReveal}
              credentialRevealPeopleAllowed={ownerPasswordState.credentialRevealPeopleAllowed}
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
