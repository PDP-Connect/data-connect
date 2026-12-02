// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { TechnicalPage } from "../../components/page-kinds.tsx";
import { Row, RowGroup } from "../../components/row.tsx";
import { RecordroomShellWithPalette } from "../../components/recordroom-shell-with-palette.tsx";
import { getProductIdentity } from "../../lib/product-identity.ts";
import { RemoteAccessSetting } from "../remote-access-setting.tsx";
import { settingsTrail } from "../settings-trail.ts"
export default function SettingsTechnicalPage() {
  const identity = getProductIdentity();
  return <RecordroomShellWithPalette>
    <TechnicalPage title="Settings technical details" trail={settingsTrail("Settings technical details")}>
      <RowGroup label="This computer"><RemoteAccessSetting appVersion={identity.version} technical /></RowGroup>
      <RowGroup label="Password">
        <p>If your password is set where DataConnect runs, change it there and restart DataConnect.</p>
        <details>
          <summary>Password environment variables</summary>
          <p><code>DATACONNECT_OWNER_PASSWORD</code> or <code>PDPP_OWNER_PASSWORD</code></p>
        </details>
      </RowGroup>
      <RowGroup label="About"><Row name={`Build · ${identity.build}`} /><Row name={`Protocol · ${identity.protocolName}`} /></RowGroup>
    </TechnicalPage>
  </RecordroomShellWithPalette>;
}
