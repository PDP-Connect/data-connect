// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import Link from "next/link"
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
import { TurnOnServerSignIn } from "../turn-on-server-sign-in.tsx"

export const metadata: Metadata = { title: "Password and sign-in" }

export default async function SignInPage({ searchParams }: { searchParams?: Promise<{ demo?: string }> }) {
  const practice = settingsPracticeFor((await searchParams)?.demo)
  const ownerSessions = practice?.inventory ?? await loadOwnerSessionInventory("/settings/password-and-sign-in")
  // Admin help is offered only with sign-in on, to a person whose password is their own here; a sign-in service handles its own way back in.
  const [hasLocalRevealProof, ownerPasswordState, ownerPasswordSet, signInHelp] = practice
    ? [practice.revealProof, { source: practice.passwordSource, isAdmin: true, credentialRevealPeopleAllowed: true }, practice.passwordSet, null] as const
    : ownerSessions.enabled
      ? await Promise.all([hasValidLocalOwnerCredentialRevealProofCookie(), loadOwnerPasswordState(), loadOwnerPasswordSet(), loadSignInHelp()])
      : [false, null, false, null] as const
  return (
    <RecordroomShellWithPalette gateOwnerAccount={ownerSessions.enabled || ownerSessions.isAdmin}>
      <ThingPage title="Password and sign-in" trail={settingsTrail("Password and sign-in")}>
        {ownerPasswordState?.source ? (
          <RowGroup id="owner-password" label="Password">
            <OwnerPasswordSetting
              canReveal={ownerPasswordState.isAdmin && ownerPasswordState.source === "desktop" && hasLocalRevealProof}
              credentialRevealPeopleAllowed={ownerPasswordState.credentialRevealPeopleAllowed}
              passwordSet={ownerPasswordSet}
              practice={!!practice}
              source={ownerPasswordState.source}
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
        ) : ownerSessions.isAdmin ? (
          <p>Sign-in is off. See <Link href="/settings/how-people-sign-in">How people sign in</Link> in Settings to turn it on.</p>
        ) : <TurnOnServerSignIn />}
      </ThingPage>
    </RecordroomShellWithPalette>
  )
}
