// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import Link from "next/link"
import type { Metadata } from "next"
import { ThingPage } from "../../components/page-kinds.tsx"
import { RowGroup } from "../../components/row.tsx"
import { RecordroomShellWithPalette } from "../../components/recordroom-shell-with-palette.tsx"
import { hasValidDesktopWindowProofCookie } from "../../lib/owner-credential-client.ts"
import { loadOwnerPasswordSet, loadOwnerPasswordState } from "../owner-password-data.ts"
import { passwordHasControl } from "../owner-password-control.ts"
import { OwnerPasswordSetting } from "../owner-password-setting.tsx"
import { ProviderLinkSetting } from "../provider-link-setting.tsx"
import { ProviderPasswordSetting } from "../provider-password-setting.tsx"
import { loadOwnerSessionInventory } from "../owner-sessions-data.ts"
import { isManagedDesktopHost, settingsPracticeFor } from "../settings-host.ts"
import { technicalPasswordNote } from "../technical/technical-words.ts"
import { SignedInSessions } from "../signed-in-sessions.tsx"
import { DesktopPairingSetting } from "../desktop-pairing-setting.tsx"
import { isInvitedPerson } from "../invited-person.ts"
import { loadSignInHelp } from "../sign-in-help/sign-in-help-data.ts"
import { SignInHelpSetting } from "../sign-in-help/sign-in-help-setting.tsx"
import { settingsTrail } from "../settings-trail.ts"
import { TurnOnServerSignIn } from "../turn-on-server-sign-in.tsx"
import { saveYourName, restoreServiceName } from "../your-name-actions.ts"
import { loadYourName } from "../your-name-data.ts"
import { YourNameSetting } from "../your-name-setting.tsx"

export const metadata: Metadata = { title: "My sign-in" }

export default async function SignInPage({ searchParams }: { searchParams?: Promise<{ demo?: string; link?: string | string[]; password?: string | string[] }> }) {
  const query = await searchParams
  const practice = settingsPracticeFor(query?.demo)
  const ownerSessions = practice?.inventory ?? await loadOwnerSessionInventory("/settings/password-and-sign-in")
  const canPairAnotherDevice = ownerSessions.enabled && !isInvitedPerson(ownerSessions)
  // Admin help is offered only with sign-in on, to a person whose password is their own here; a sign-in service handles its own way back in.
  const [hasDesktopWindowProof, ownerPasswordState, ownerPasswordSet, signInHelp] = practice
    ? [practice.inDesktopApp, { source: practice.passwordSource, isAdmin: true, severalPeople: false, signInName: null }, practice.passwordSet, null] as const
    : ownerSessions.enabled
      ? await Promise.all([hasValidDesktopWindowProofCookie(), loadOwnerPasswordState(), loadOwnerPasswordSet(), loadSignInHelp()])
      : [false, null, false, null] as const
  const passwordOutcome = typeof query?.password === "string" ? query.password : undefined
  // Each person names themself here: the signed-in person, or with sign-in off the install's only person. The account
  // view decides who that is and has no answer when nobody can be chosen; the practice pages have no person to name.
  const yourName = practice ? undefined : await loadYourName()
  const ownerPasswordSource = ownerPasswordState?.source
  const inDesktopApp = Boolean(ownerPasswordState?.isAdmin) && ownerPasswordSource === "desktop" && hasDesktopWindowProof
  // With nothing to press, the password is one sentence of the page, not a group headed "Password".
  const passwordLabel = ownerPasswordState && ownerPasswordSource && passwordHasControl({
    inDesktopApp,
    severalPeople: ownerPasswordState.severalPeople,
    source: ownerPasswordSource,
  }) ? "Password" : undefined
  return (
    <RecordroomShellWithPalette gateOwnerAccount={ownerSessions.enabled || ownerSessions.isAdmin}>
      <ThingPage title="My sign-in" trail={settingsTrail("My sign-in")}>
        <p>{technicalPasswordNote(isManagedDesktopHost(practice))}</p>
        {yourName !== undefined ? (
          // The textbox's own label says "Your name"; a heading over it would print it twice.
          <RowGroup id="your-name">
            <YourNameSetting
              name={yourName.name}
              nameSource={yourName.nameSource}
              save={saveYourName}
              serviceLabel={yourName.serviceLabel}
              serviceName={yourName.serviceName}
              restoreServiceName={restoreServiceName}
            />
          </RowGroup>
        ) : null}
        {ownerPasswordState?.source ? (
          <RowGroup id="owner-password" label={passwordLabel}>
            {ownerPasswordState.source === "provider" ? (
              <ProviderPasswordSetting outcome={passwordOutcome} signInName={ownerPasswordState.signInName} />
            ) : (
              <>
                {passwordOutcome === "added" ? <p role="status">Password added. You can now sign in with it.</p> : null}
                <OwnerPasswordSetting
                  inDesktopApp={inDesktopApp}
                  severalPeople={ownerPasswordState.severalPeople}
                  passwordSet={ownerPasswordSet}
                  practice={!!practice}
                  source={ownerPasswordState.source}
                />
                {/* Forgot it: the server replaces a password it keeps after a fresh sign-in with the linked service. */}
                {ownerPasswordState.source === "app" && !practice ? (
                  <ProviderPasswordSetting mode="replace" outcome={passwordOutcome} signInName={ownerPasswordState.signInName} />
                ) : null}
              </>
            )}
          </RowGroup>
        ) : null}
        {/* Linking asks for this person’s password and their session: with sign-in off there is neither. */}
        {practice || !ownerSessions.enabled ? null : <ProviderLinkSetting outcome={typeof query?.link === "string" ? query.link : undefined} />}
        {signInHelp?.available ? (
          <RowGroup id="sign-in-help" label="Recovery">
            <SignInHelpSetting hasRecoveryCode={signInHelp.hasRecoveryCode} on={signInHelp.on} />
          </RowGroup>
        ) : null}
        {ownerSessions.enabled ? (
          <RowGroup id="signed-in-devices" label="Signed-in devices">
            <SignedInSessions practice={!!practice} sessions={ownerSessions.sessions} />
            {canPairAnotherDevice ? <DesktopPairingSetting practice={!!practice} /> : null}
          </RowGroup>
        ) : ownerSessions.isAdmin ? (
          <p>Sign-in is off. See <Link href="/settings/how-people-sign-in">How people sign in</Link> in Settings to turn it on.</p>
        ) : <TurnOnServerSignIn />}
      </ThingPage>
    </RecordroomShellWithPalette>
  )
}
