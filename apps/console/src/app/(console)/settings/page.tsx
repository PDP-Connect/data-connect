// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Metadata } from "next"
import { SCRIPT_ACCESS_LABEL } from "../deployment/tokens/script-access-label.ts";
import { ListPage } from "../components/page-kinds.tsx"
import { Row, RowGroup } from "../components/row.tsx"
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx"
import { getProductIdentity } from "@/app/(console)/lib/product-identity.ts"
import { hasValidLocalOwnerCredentialRevealProofCookie } from "../lib/owner-credential-client.ts"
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
          {ownerSessions.enabled ? (practice ? <DesktopPairingSetting practice /> : <DesktopPairingSetting />) : null}
          <NotificationsRow practice={!!practice} />
        </RowGroup>
        <RowGroup label="Updates">
          <Row external href="https://github.com/PDP-Connect/data-connect/releases" name={`DataConnect ${identity.version}`} second="See the latest version" />
          <Row href="/settings/packages" name="Data source updates" second={summary.updates === null ? "Could not check" : summary.updates ? `${summary.updates} available` : "All up to date"} />
        </RowGroup>
        <RowGroup label="Tools and integrations">
          <Row href="/deployment/tokens" name={SCRIPT_ACCESS_LABEL} second={summary.tokens === null ? "Could not check" : String(summary.tokens || "None")} />
          <Row href="/device-exporters" name="Collectors on your devices" second={summary.collectors === null ? "Could not check" : summary.collectors ? `${summary.collectors} sending` : "None sending"} />
          <Row href="/event-subscriptions" name="Webhooks" second={<>Sends updates to apps · {summary.webhooks === null ? "Could not check" : (summary.webhooks || "None")}</>} />
          <Row href="/deployment/provider-apps" name="Sign-in apps for data sources" />
        </RowGroup>
        <RowGroup label="Help and checks">
          <Row href="/deployment" name="Server checks" second="Checks that DataConnect itself is working" />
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
        <DeveloperModeSetting />
      </ListPage>
    </RecordroomShellWithPalette>
  )
}
