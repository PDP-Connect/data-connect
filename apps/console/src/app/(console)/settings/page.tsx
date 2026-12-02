// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { PageHeader, Section } from "@pdpp/operator-ui/components/primitives"
import type { Metadata } from "next"
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx"
import { getProductIdentity } from "@/app/(console)/lib/product-identity.ts"
import { hasValidLocalOwnerCredentialRevealProofCookie } from "../lib/owner-credential-client.ts"
import { AboutSection } from "./about-section.tsx"
import { DesktopPairingSetting } from "./desktop-pairing-setting.tsx"
import { DesktopSettingsSetting } from "./desktop-settings-setting.tsx"
import { DeveloperModeSetting } from "./developer-mode-setting.tsx"
import { RecoveryKeySetting } from "./recovery-key-setting.tsx"
import { RemoteAccessSetting } from "./remote-access-setting.tsx"
import { OwnerSessionsSetting } from "./owner-sessions-setting.tsx"
import { loadOwnerSessionInventory } from "./owner-sessions-data.ts"
import { loadOwnerPasswordSet, loadOwnerPasswordState } from "./owner-password-data.ts"
import { OwnerPasswordSetting } from "./owner-password-setting.tsx"

export const metadata: Metadata = {
  title: "Settings",
}

export default async function SettingsPage() {
  const identity = getProductIdentity()
  // Desktop and vault-recovery settings write command files only the managed
  // desktop host answers; on a server they would do nothing.
  const managedDesktopHost = process.env.PDPP_MANAGED_DESKTOP_HOST === "1"
  const [hasLocalRevealProof, ownerSessions, ownerPasswordState, ownerPasswordSet] =
    await Promise.all([
      hasValidLocalOwnerCredentialRevealProofCookie(),
      loadOwnerSessionInventory(),
      loadOwnerPasswordState(),
      loadOwnerPasswordSet(),
    ])
  const ownerPasswordSource = ownerPasswordState.source

  return (
    <RecordroomShellWithPalette>
      <main className="mx-auto grid w-full max-w-5xl gap-6 px-4 py-6">
        <PageHeader
          description="Control optional features for this browser and the way this Personal Server can be reached."
          title="Settings"
        />
        <Section
          description="Reveal connector surfaces intended for local development and connector testing."
          title="Developer mode"
        >
          <DeveloperModeSetting />
        </Section>
        {ownerPasswordState.isAdmin ? (
          <Section
            id="remote-access"
            description="Use DataConnect from your phone, or let AI apps like ChatGPT reach it."
            title="Remote access"
          >
            <RemoteAccessSetting appVersion={identity.version} />
          </Section>
        ) : null}
        {ownerPasswordSource ? (
          <Section
            id="owner-password"
            description={
              ownerPasswordSource === "env"
                ? "Change the password used to sign in to this Personal Server."
                : undefined
            }
            title="Owner password"
          >
            <OwnerPasswordSetting
              canReveal={
                ownerPasswordState.isAdmin &&
                ownerPasswordSource === "desktop" &&
                hasLocalRevealProof
              }
              credentialRevealPeopleAllowed={ownerPasswordState.credentialRevealPeopleAllowed}
              managedDesktop={managedDesktopHost}
              passwordSet={ownerPasswordSet}
              source={ownerPasswordSource}
            />
          </Section>
        ) : null}
        {ownerSessions.enabled ? (
          <Section
            description="Review signed-in devices and command-line tokens. Signing one out blocks its next request."
            title="Owner sessions"
          >
            <OwnerSessionsSetting
              bearers={ownerSessions.bearers}
              sessions={ownerSessions.sessions}
            />
          </Section>
        ) : null}
        {ownerSessions.enabled ? (
          <Section
            description="Pair the DataConnect desktop app with this server. The desktop shows this server's console and signs in as you."
            title="Attach a desktop app"
          >
            <DesktopPairingSetting />
          </Section>
        ) : null}
        {ownerSessions.isAdmin ? (
          <Section title="Server">
            <a className="underline" href="/owner/people">People</a>
          </Section>
        ) : null}
        {managedDesktopHost && ownerPasswordState.isAdmin ? (
          <>
            <Section
              description="Control how DataConnect starts on this computer."
              title="Desktop"
            >
              <DesktopSettingsSetting />
            </Section>
            <Section
              description="Export a printable code that can restore access to your Personal Server vault if your system keychain ever loses its key."
              title="Vault recovery code"
            >
              <RecoveryKeySetting />
            </Section>
          </>
        ) : null}
        <AboutSection identity={identity} />
      </main>
    </RecordroomShellWithPalette>
  )
}
