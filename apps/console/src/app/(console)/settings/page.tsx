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
import { AppearanceSetting } from "./appearance-setting.tsx"
import { loadSettingsSummary } from "./settings-summary-data.ts"
import { AboutSection } from "./about-section.tsx"
import { EarlyFeatureRows } from "./early-feature-rows.tsx"
import { readEarlyFeatures } from "../lib/ref-client.ts"
import { ThisComputerRow } from "./desktop-settings-setting.tsx"
import { loadOwnerPasswordSet, loadOwnerPasswordState } from "./owner-password-data.ts"
import { loadOwnerSessionInventory } from "./owner-sessions-data.ts"
import { signedInDevices } from "./signed-in-model.ts"
import { readPersonLanguage } from "../history/server-day.ts"
import { isInvitedPerson } from "./invited-person.ts"
import { TurnOnServerSignIn } from "./turn-on-server-sign-in.tsx"
import { countWords } from "@pdpp/display/plain-words"
import { SCRIPT_ACCESS_LABEL } from "../deployment/tokens/script-access-label.ts"

export const metadata: Metadata = {
  title: "Settings",
}

/** The count covers data sources only. Nothing here checks for a newer DataConnect. */
function dataSourceUpdateWords(updates: number | null): string {
  if (updates === null) return "Could not check data sources"
  if (updates === 0) return "data sources up to date"
  return `${countWords(updates, { one: "data source update", other: "data source updates" }, "en-US")} available`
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
  const flags = await readEarlyFeatures()
  const ownerPasswordSource = ownerPasswordState?.source

  const signedIn = ownerSessions.enabled ? signedInDevices(ownerSessions.sessions.length, await readPersonLanguage()) : null
  const signInWords = ownerPasswordSource ? technicalPasswordState(ownerPasswordSet) : undefined

  const updates = practice ? 0 : canManageServer ? (await loadSettingsSummary()).updates : null

  return (
    <RecordroomShellWithPalette gateOwnerAccount={ownerSessions.enabled || canManageServer}>
      <LegacyDeveloperModeLink />
      <ListPage title="Settings">
        <RowGroup label="Your account">
          <Row href="/settings/password-and-sign-in" name="My sign-in" second={signInWords} />
          <Row href="/settings/password-and-sign-in#signed-in-devices" name="Signed-in devices" second={signedIn ?? undefined} />
          <NotificationsRow practice={!!practice} />
          <AppearanceSetting />
          <Row href="/privacy" name="Privacy" />
        </RowGroup>
        {canManageServer ? (
          <RowGroup label="This server" note="Only admins see this part.">
            <Row href="/settings/people" name="People" second="Who can sign in to this server" />
            <Row href="/settings/how-people-sign-in" name="How people sign in" second="Set up a sign-in service for invited people" />
            {managedDesktopHost ? <RemoteAccessRow practiceName={practice?.name} /> : <Row href="/settings/remote-access" name="Remote access" />}
            <Row href="/settings/storage" name="Storage" second="Space used by each person" />
            <Row href="/settings/data-source-updates" name="Data source updates" second={`DataConnect ${identity.version} · ${dataSourceUpdateWords(updates)}`} />

            <Row href="/settings/troubleshooting" name="Troubleshooting" second="Check server health and find what went wrong" />
            {managedDesktopHost && inDesktopApp ? <>{practice ? <Row href="/settings/this-computer" name="This computer" second="Keeps running when the window is closed" /> : <ThisComputerRow />}<Row href="/settings/recovery-code" name="Recovery code" /></> : null}
          </RowGroup>
        ) : null}
        <EarlyFeatureRows canManage={canManageServer && !practice} saved={flags} />
        {!ownerSessions.enabled && !canManageServer ? <TurnOnServerSignIn /> : null}
        <RowGroup label="For developers">
          <Row href="/server-checks/access-for-scripts-and-tools" name={SCRIPT_ACCESS_LABEL} />
          {canManageServer ? <Row href="/server-checks/sign-in-apps-for-data-sources" name="Sign-in apps for data sources" /> : null}
          <Row href="/webhooks" name="Webhooks" />
          {flags?.deviceSources ? <Row href="/device-exporters" name="Copy from your own devices · Early" /> : null}
          <Row href="/settings/for-developers" name="More developer settings" />
        </RowGroup>
        <AboutSection />
      </ListPage>
    </RecordroomShellWithPalette>
  )
}
