// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { Metadata } from "next"
import { ThingPage } from "../../components/page-kinds.tsx"
import { RowGroup } from "../../components/row.tsx"
import { RecordroomShellWithPalette } from "../../components/recordroom-shell-with-palette.tsx"
import { hasValidLocalOwnerCredentialRevealProofCookie } from "../../lib/owner-credential-client.ts"
import { loadOwnerPasswordSet, loadOwnerPasswordState } from "../owner-password-data.ts"
import { OwnerPasswordSetting } from "../owner-password-setting.tsx"
import { ProviderLinkSetting } from "../provider-link-setting.tsx"
import { ProviderPasswordSetting } from "../provider-password-setting.tsx"
import { loadOwnerSessionInventory } from "../owner-sessions-data.ts"
import { settingsPracticeFor } from "../settings-host.ts"
import { SignedInSessions } from "../signed-in-sessions.tsx"
import { settingsTrail } from "../settings-trail.ts"

export const metadata: Metadata = { title: "My sign-in" }

export default async function SignInPage({ searchParams }: { searchParams?: Promise<{ demo?: string; link?: string | string[]; password?: string | string[] }> }) {
  const query = await searchParams
  const practice = settingsPracticeFor(query?.demo)
  const [hasLocalRevealProof, ownerSessions, ownerPasswordState, ownerPasswordSet] =
    practice
      ? [practice.revealProof, practice.inventory, { source: practice.passwordSource, isAdmin: true, credentialRevealPeopleAllowed: true, signInName: null }, practice.passwordSet] as const
      : await Promise.all([
          hasValidLocalOwnerCredentialRevealProofCookie(),
          loadOwnerSessionInventory(),
          loadOwnerPasswordState(),
          loadOwnerPasswordSet(),
        ])
  const ownerPasswordSource = ownerPasswordState.source
  const passwordOutcome = typeof query?.password === "string" ? query.password : undefined
  return (
    <RecordroomShellWithPalette>
      <ThingPage title="My sign-in" trail={settingsTrail("My sign-in")}>
        {ownerPasswordSource ? (
          <RowGroup id="owner-password" label="Password">
            {ownerPasswordSource === "provider" ? (
              <ProviderPasswordSetting outcome={passwordOutcome} signInName={ownerPasswordState.signInName} />
            ) : (
              <>
                {passwordOutcome === "added" ? <p role="status">Password added. You can now sign in with it.</p> : null}
                <OwnerPasswordSetting
                  canReveal={ownerPasswordState.isAdmin && ownerPasswordSource === "desktop" && hasLocalRevealProof}
                  credentialRevealPeopleAllowed={ownerPasswordState.credentialRevealPeopleAllowed}
                  passwordSet={ownerPasswordSet}
                  practice={!!practice}
                  source={ownerPasswordSource}
                />
                {/* Forgot it: the server replaces a password it keeps after a fresh sign-in with the linked service. */}
                {ownerPasswordSource === "app" && !practice ? (
                  <ProviderPasswordSetting mode="replace" outcome={passwordOutcome} signInName={ownerPasswordState.signInName} />
                ) : null}
              </>
            )}
          </RowGroup>
        ) : null}
        {practice ? null : <ProviderLinkSetting outcome={typeof query?.link === "string" ? query.link : undefined} />}
        {ownerSessions.enabled ? (
          <RowGroup label="Signed-in devices">
            <SignedInSessions practice={!!practice} sessions={ownerSessions.sessions} />
          </RowGroup>
        ) : null}
      </ThingPage>
    </RecordroomShellWithPalette>
  )
}
