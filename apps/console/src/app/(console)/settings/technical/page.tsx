// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { TechnicalPage } from "../../components/page-kinds.tsx";
import { Row, RowGroup } from "../../components/row.tsx";
import { RecordroomShellWithPalette } from "../../components/recordroom-shell-with-palette.tsx";
import { getProductIdentity } from "../../lib/product-identity.ts";
import { desktopRestartOffer } from "../desktop-restart.ts";
import { RemoteAccessSetting } from "../remote-access-setting.tsx";
import { isManagedDesktopHost } from "../settings-host.ts";
import { readIsInvitedPerson } from "../admin-page-guard.ts";
import { settingsTrail } from "../settings-trail.ts"
import { technicalPasswordNote } from "./technical-words.ts";
import { loadStorage } from "../people/people-data.ts";
import { spaceUsedWords } from "../space-used-words.ts";

export default async function SettingsTechnicalPage() {
  const canManageServer = !(await readIsInvitedPerson("/settings/technical"));
  const storage = canManageServer ? await loadStorage() : null;
  const identity = getProductIdentity();
  const desktop = isManagedDesktopHost(null);
  return <RecordroomShellWithPalette>
    <TechnicalPage intro="Facts about this installation, for whoever is helping you with a problem." title="Technical details for Settings" trail={settingsTrail("Technical details")}>
      {canManageServer ? <RowGroup label="Remote access"><RemoteAccessSetting appVersion={identity.version} restart={desktopRestartOffer()} technical /></RowGroup> : null}
      {canManageServer ? <RowGroup label="Storage"><Row name="Server storage" href="/settings/storage" time={storage ? spaceUsedWords(storage.serverStorageBytes ?? null, storage.serverMeasuredAt) : "Could not read the storage size"} /></RowGroup> : null}
      <RowGroup label="Password"><p>{technicalPasswordNote(desktop)}</p></RowGroup>
      <RowGroup label="Versions"><Row name="DataConnect" second={identity.version} /><Row name={identity.protocolName} second="Protocol" /></RowGroup>
    </TechnicalPage>
  </RecordroomShellWithPalette>;
}
