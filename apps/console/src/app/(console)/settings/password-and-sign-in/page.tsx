// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import Link from "next/link"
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
import { TurnOnServerSignIn } from "../turn-on-server-sign-in.tsx"

export const metadata: Metadata = { title: "Password and sign-in" }

export default async function SignInPage({ searchParams }: { searchParams?: Promise<{ demo?: string }> }) {
  const practice = settingsPracticeFor((await searchParams)?.demo)
  const ownerSessions = practice?.inventory ?? await loadOwnerSessionInventory("/settings/password-and-sign-in")
  const [hasLocalRevealProof, ownerPasswordState, ownerPasswordSet] = practice
    ? [practice.revealProof, { source: practice.passwordSource, isAdmin: true, credentialRevealPeopleAllowed: true }, practice.passwordSet] as const
    : ownerSessions.enabled
      ? await Promise.all([hasValidLocalOwnerCredentialRevealProofCookie(), loadOwnerPasswordState(), loadOwnerPasswordSet()])
      : [false, null, false] as const
  const ownerPasswordSource = ownerPasswordState?.source
  const canReveal = Boolean(ownerPasswordState?.isAdmin) && ownerPasswordSource === "desktop" && hasLocalRevealProof
  // With nothing to press, the password is one sentence of the page, not a group headed "Password".
  const passwordLabel = ownerPasswordState && ownerPasswordSource && passwordHasControl({
    canReveal,
    credentialRevealPeopleAllowed: ownerPasswordState.credentialRevealPeopleAllowed,
    source: ownerPasswordSource,
  }) ? "Password" : undefined
  return (
    <RecordroomShellWithPalette gateOwnerAccount={ownerSessions.enabled || ownerSessions.isAdmin}>
      <ThingPage title="Password and sign-in" trail={settingsTrail("Password and sign-in")}>
        {ownerPasswordState?.source ? (
          <RowGroup id="owner-password" label={passwordLabel}>
            <OwnerPasswordSetting
              canReveal={canReveal}
              credentialRevealPeopleAllowed={ownerPasswordState.credentialRevealPeopleAllowed}
              passwordSet={ownerPasswordSet}
              practice={!!practice}
              source={ownerPasswordState.source}
            />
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
