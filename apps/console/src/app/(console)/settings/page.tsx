// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { technicalPasswordState } from "./technical/technical-words.ts";
import type { Metadata } from "next"
import { LegacyDeveloperModeLink } from "./legacy-developer-mode-link.tsx"
import { ListPage } from "../components/page-kinds.tsx"
import { Row, RowGroup } from "../components/row.tsx"
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx"
import { getProductIdentity } from "@/app/(console)/lib/product-identity.ts"
import { hasValidDesktopWindowProofCookie } from "../lib/owner-credential-client.ts"
import { RemoteAccessRow } from "./remote-access-row.tsx"
import { isManagedDesktopHost, settingsPracticeFor } from "./settings-host.ts"
import { NotificationsRow } from "./notifications-row.tsx"
import { loadSettingsSummary } from "./settings-summary-data.ts"
import { QuitDesktop } from "./quit-desktop.tsx"
import { readRunningSyncs } from "./quit-desktop-actions.ts"
import { AboutSection } from "./about-section.tsx"
import { DesktopPairingSetting } from "./desktop-pairing-setting.tsx"
import { DesktopSettingsPractice } from "./desktop-settings-practice.tsx"
import { DesktopSettingsSetting } from "./desktop-settings-setting.tsx"
import { loadOwnerPasswordSet, loadOwnerPasswordState } from "./owner-password-data.ts"
import { loadOwnerSessionInventory } from "./owner-sessions-data.ts"
import { signedInDevices } from "./signed-in-model.ts"
import { readPersonLanguage } from "../history/server-day.ts"
import { isInvitedPerson } from "./invited-person.ts"
import { RecoveryKeySetting } from "./recovery-key-setting.tsx"
import { TurnOnServerSignIn } from "./turn-on-server-sign-in.tsx"

export const metadata: Metadata = {
  title: "Settings",
}

/** The server checks are for the admin; a member's page holds their own tokens, webhooks and early features. */
function developersSecond(isAdmin: boolean): string {
  return isAdmin ? "Tokens, webhooks, server checks and early features" : "Tokens, webhooks and early features"
}

export default async function SettingsPage({ searchParams }: { searchParams?: Promise<{ demo?: string }> }) {
  const demo = (await searchParams)?.demo
  const practice = settingsPracticeFor(demo)
  const identity = getProductIdentity()
  const managedDesktopHost = isManagedDesktopHost(practice)
  // The desktop-window proof is a cookie check: it starts with the session read instead of after it.
  const [ownerSessions, desktopWindowProof] = practice
    ? [practice.inventory, practice.inDesktopApp] as const
    : await Promise.all([loadOwnerSessionInventory(), hasValidDesktopWindowProofCookie()])
  const [inDesktopApp, ownerPasswordState, ownerPasswordSet] = practice
    ? [desktopWindowProof, { source: practice.passwordSource, severalPeople: false }, practice.passwordSet] as const
    : ownerSessions.enabled
      ? [desktopWindowProof, ...await Promise.all([loadOwnerPasswordState(), loadOwnerPasswordSet()])] as const
      : [false, null, false] as const
  const canManageServer = !isInvitedPerson(ownerSessions)
  const ownerPasswordSource = ownerPasswordState?.source

  const signedIn = ownerSessions.enabled ? signedInDevices(ownerSessions.sessions.length, await readPersonLanguage()) : null
  const signInWords = [ownerPasswordSource ? (technicalPasswordState(ownerPasswordSet)) : null, signedIn].filter(Boolean).join(" · ") || undefined

  const updates = practice ? 0 : canManageServer ? (await loadSettingsSummary()).updates : null

  return (
    <RecordroomShellWithPalette gateOwnerAccount={ownerSessions.enabled || canManageServer}>
      <LegacyDeveloperModeLink />
      <ListPage technical="/settings/technical" title="Settings">
        <RowGroup label="Access and alerts">
          {canManageServer ? (managedDesktopHost ? <RemoteAccessRow practiceName={practice?.name} /> : <Row href="/settings/remote-access" name="Remote access" />) : null}
          <Row href="/settings/password-and-sign-in" name="My sign-in" second={signInWords} />
          {/* Pairing a desktop is an admin action, like the other server rows on this page. */}
          {ownerSessions.enabled && canManageServer ? (practice ? <DesktopPairingSetting practice /> : <DesktopPairingSetting />) : null}
          <NotificationsRow practice={!!practice} />
        </RowGroup>
        {canManageServer ? (
          <RowGroup label="Updates">
            <Row external href="https://github.com/PDP-Connect/data-connect/releases" name={`DataConnect ${identity.version}`} second="See the latest version" />
            <Row href="/settings/data-source-updates" name="Data source updates" second={updates === null ? "Could not check" : updates ? `${updates} available` : "All up to date"} />
          </RowGroup>
        ) : null}
        {canManageServer ? (
          <RowGroup label="Server">
            <Row href="/settings/people" name="People" second="Who can sign in to this server" />
            <Row href="/settings/how-people-sign-in" name="How people sign in" second="Set up a sign-in service for invited people" />
            <Row href="/settings/storage" name="Storage" second="Space used by each person" />
          </RowGroup>
        ) : null}
        {!ownerSessions.enabled && !canManageServer ? <TurnOnServerSignIn /> : null}
        <RowGroup label="More">
          <Row href="/settings/for-developers" name="For developers" second={developersSecond(canManageServer)} />
        </RowGroup>
        {managedDesktopHost && inDesktopApp && canManageServer ? (
          <RowGroup label="This computer" note="Control how DataConnect starts on the computer that runs it.">
            <QuitDesktop readRunning={readRunningSyncs} />
            {practice ? <DesktopSettingsPractice /> : <DesktopSettingsSetting />}
            <Row name="Recovery code">
              {practice ? <RecoveryKeySetting passwordSource={ownerPasswordSource} practice practiceState={practice.recoveryState} /> : <RecoveryKeySetting passwordSource={ownerPasswordSource} severalPeople={ownerPasswordState?.severalPeople === true} />}
            </Row>
          </RowGroup>
        ) : null}
        <AboutSection />
      </ListPage>
    </RecordroomShellWithPalette>
  )
}
