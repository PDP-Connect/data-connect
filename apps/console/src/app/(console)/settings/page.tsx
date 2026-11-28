// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Metadata } from "next"
import { buttonClass } from "../components/button-class.ts"
import { ListPage } from "../components/page-kinds.tsx"
import { Row, RowGroup } from "../components/row.tsx"
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx"
import { getProductIdentity } from "@/app/(console)/lib/product-identity.ts"
import { hasValidLocalOwnerCredentialRevealProofCookie } from "../lib/owner-credential-client.ts"
import { OpenExternalLink } from "../components/open-external-link.tsx"
import { RemoteAccessRow } from "./remote-access-row.tsx"
import { isManagedDesktopHost, settingsPracticeFor } from "./settings-host.ts"
import { NotificationsRow } from "./notifications-row.tsx"
import { loadSettingsSummary } from "./settings-summary-data.ts"
import { AboutSection } from "./about-section.tsx"
import { DesktopPairingSetting } from "./desktop-pairing-setting.tsx"
import { DesktopSettingsPractice } from "./desktop-settings-practice.tsx"
import { DesktopSettingsSetting } from "./desktop-settings-setting.tsx"
import { DeveloperModeSetting } from "./developer-mode-setting.tsx"
import { loadOwnerPasswordSet, loadOwnerPasswordSource } from "./owner-password-data.ts"
import { loadOwnerSessionInventory } from "./owner-sessions-data.ts"
import { RecoveryKeySetting } from "./recovery-key-setting.tsx"

export const metadata: Metadata = {
  title: "Settings",
}

export default async function SettingsPage({ searchParams }: { searchParams?: Promise<{ demo?: string }> }) {
  const demo = (await searchParams)?.demo
  const practice = settingsPracticeFor(demo)
  const identity = getProductIdentity()
  const managedDesktopHost = isManagedDesktopHost(practice)
  const [hasLocalRevealProof, ownerSessions, ownerPasswordSource, ownerPasswordSet] =
    practice ? [practice.revealProof, practice.inventory, practice.passwordSource, practice.passwordSet] as const : await Promise.all([
      hasValidLocalOwnerCredentialRevealProofCookie(),
      loadOwnerSessionInventory(),
      loadOwnerPasswordSource(),
      loadOwnerPasswordSet(),
    ])

  const signedIn = ownerSessions.enabled ? `${ownerSessions.sessions.length} signed in` : null
  const signInWords = [ownerPasswordSource ? (ownerPasswordSet ? "Password set" : "No password yet") : null, signedIn].filter(Boolean).join(" · ") || undefined

  const summary = practice ? { tokens: 2, collectors: 4, webhooks: 0, updates: 0, publicAddress: practice.publicAddress } : await loadSettingsSummary()

  return (
    <RecordroomShellWithPalette>
      <ListPage technical="/settings/technical" title="Settings">
        <RowGroup label="Access and alerts">
          {managedDesktopHost ? <RemoteAccessRow practiceName={practice?.name} /> : <Row href="/settings/remote-access" name="Remote access" />}
          <Row href="/settings/sign-in" name="Password and sign-in" second={signInWords} />
          <Row href="/deployment/tokens" name="Tokens for scripts and tools" second={summary.tokens === null ? "Could not check" : summary.tokens ? String(summary.tokens) : "None"} />
          <NotificationsRow practice={!!practice} />
        </RowGroup>
        <RowGroup label="Updates">
          <Row
            action={<OpenExternalLink className={buttonClass()} href="https://github.com/PDP-Connect/data-connect/releases">See the latest version</OpenExternalLink>}
            name={`DataConnect ${identity.version}`}
          />
          <Row href="/settings/packages" name="Data source updates" second={summary.updates === null ? "Could not check" : summary.updates ? `${summary.updates} available` : "All up to date"} />
        </RowGroup>
        <RowGroup label="Advanced" note="For scripts, other devices, and people who run DataConnect on a server.">
          {ownerSessions.enabled ? (practice ? <DesktopPairingSetting practice /> : <DesktopPairingSetting />) : null}
          <Row href="/device-exporters" name="Collectors on your devices" second={summary.collectors === null ? "Could not check" : `${summary.collectors} sending`} />
          <Row href="/event-subscriptions" name="Webhooks" second={summary.webhooks === null ? "Could not check" : String(summary.webhooks)} />
          <Row href="/deployment" name="Server" second="Checks that DataConnect itself is working" />
          <Row href="/deployment/provider-apps" name="Sign-in apps for data sources" />
          <DeveloperModeSetting />
        </RowGroup>
        {managedDesktopHost && hasLocalRevealProof ? (
          <RowGroup label="This computer" note="Control how DataConnect starts on the computer that runs it.">
            {practice ? <DesktopSettingsPractice /> : <DesktopSettingsSetting />}
            <Row name="Recovery code">
              {practice ? <RecoveryKeySetting passwordSource={ownerPasswordSource} practice practiceState={practice.recoveryState} /> : <RecoveryKeySetting passwordSource={ownerPasswordSource} />}
            </Row>
          </RowGroup>
        ) : null}
        <AboutSection identity={identity} />
      </ListPage>
    </RecordroomShellWithPalette>
  )
}
