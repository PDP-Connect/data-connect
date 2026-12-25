// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Metadata } from "next"
import { SCRIPT_ACCESS_LABEL } from "../../deployment/tokens/script-access-label.ts"
import { ListPage } from "../../components/page-kinds.tsx"
import { Row, RowGroup } from "../../components/row.tsx"
import { RecordroomShellWithPalette } from "../../components/recordroom-shell-with-palette.tsx"
import { readEarlyFeatures } from "../../lib/ref-client.ts"
import { readIsInvitedPerson } from "../admin-page-guard.ts"
import { settingsTrail } from "../settings-trail.ts"

export const metadata: Metadata = { title: "For developers" }

/** The one door to the pages for someone who runs a server or writes scripts; the menu does not list them. */
export default async function DeveloperSettingsPage() {
  // Provider apps and server checks belong to the whole server; a member sees only what is theirs.
  const [invited, flags] = await Promise.all([readIsInvitedPerson("/settings/for-developers"), readEarlyFeatures()])
  const canManageServer = !invited
  return (
    <RecordroomShellWithPalette>
      <ListPage
        intro="For people who run their own server or write scripts. You do not need any of this to use DataConnect."
        title="For developers"
        trail={settingsTrail("For developers")}
      >
        <RowGroup label="Access">
          <Row href="/server-checks/access-for-scripts-and-tools" name={SCRIPT_ACCESS_LABEL} second="Let a script you run read all your data without signing in." />
          {canManageServer ? <Row href="/server-checks/sign-in-apps-for-data-sources" name="Sign-in apps for data sources" second="Shared sign-in details that some data sources need." /> : null}
          <Row href="/webhooks" name="Webhooks" second="Tell another app when something new arrives." />
          {flags?.developmentSources ? <Row href="/apps/request" name="Test an access request" second="Register a test app and answer its request yourself." /> : null}
        </RowGroup>
        <RowGroup label={canManageServer ? "Your server" : "Your devices"}>
          {flags?.deviceSources ? <Row href="/device-exporters" name="Collectors on your devices · Early" second="Send data from a phone or computer DataConnect cannot reach." /> : null}
          <Row id="developer-mode" href="/settings#early-features" name="Early features" />
        </RowGroup>
      </ListPage>
    </RecordroomShellWithPalette>
  )
}
