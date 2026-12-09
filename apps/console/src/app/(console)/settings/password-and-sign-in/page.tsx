// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { Metadata } from "next"
import { ThingPage } from "../../components/page-kinds.tsx"
import { RowGroup } from "../../components/row.tsx"
import { RecordroomShellWithPalette } from "../../components/recordroom-shell-with-palette.tsx"
import { hasValidLocalOwnerCredentialRevealProofCookie } from "../../lib/owner-credential-client.ts"
import { loadOwnerPasswordSet, loadOwnerPasswordState } from "../owner-password-data.ts"
import { OwnerPasswordSetting } from "../owner-password-setting.tsx"
import { loadOwnerSessionInventory } from "../owner-sessions-data.ts"
import { settingsPracticeFor } from "../settings-host.ts"
import { SignedInSessions } from "../signed-in-sessions.tsx"
import { setSignInHelpAction } from "../sign-in-help/sign-in-help-actions.ts"
import { loadSignInHelp } from "../sign-in-help/sign-in-help-data.ts"
import { SignInHelpSetting } from "../sign-in-help/sign-in-help-setting.tsx"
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
  // Offered only to a person whose password is their own here; a sign-in service handles its own way back in.
  const signInHelp = practice ? null : await loadSignInHelp()
  return (
    <RecordroomShellWithPalette>
      <ThingPage title="Password and sign-in" trail={settingsTrail("Password and sign-in")}>
        {ownerPasswordSource ? (
          <RowGroup id="owner-password" label="Password">
            <OwnerPasswordSetting
              canReveal={ownerPasswordState.isAdmin && ownerPasswordSource === "desktop" && hasLocalRevealProof}
              credentialRevealPeopleAllowed={ownerPasswordState.credentialRevealPeopleAllowed}
              passwordSet={ownerPasswordSet}
              practice={!!practice}
              source={ownerPasswordSource}
            />
          </RowGroup>
        ) : null}
        {signInHelp?.available ? (
          <RowGroup id="sign-in-help" label="Recovery">
            <SignInHelpSetting on={signInHelp.on} setHelp={setSignInHelpAction} />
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
