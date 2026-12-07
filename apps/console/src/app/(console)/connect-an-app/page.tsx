// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { RecordroomShellWithPalette } from "../components/recordroom-shell-with-palette.tsx";
import { RemoteAccessSetting } from "../settings/remote-access-setting.tsx";
import { requestOwnerPasswordWindowAction } from "../settings/owner-password-first-setup-actions.ts";
import { dataHome } from "../sources/add/data-home.ts";
import { namedAssistantName, selectedAssistant } from "../connect/assistants.ts";
import { readPersonZone } from "../history/server-day.ts";
import { loadConnect } from "../connect/load-connect.ts";
import { RefreshConnect } from "../connect/refresh-connect.tsx";
export const dynamic = "force-dynamic";
export default async function ConnectPage({ searchParams }: { searchParams: Promise<{ demo?: string; app?: string; request?: string }> }) {
  const { demo, app, request } = await searchParams;
  const home = dataHome();
  const practice = process.env.NODE_ENV !== "production" && Boolean(demo);
  const model = await loadConnect(demo, app, request);
  const zone = await readPersonZone();
  return (
    <RecordroomShellWithPalette showLiveStatus={false}>
      <RefreshConnect
        appId={app}
        requestId={request}
        initial={model}
        zone={zone}
        key={`${app || "chooser"}:${request || ""}`}
        practice={practice}
        desktop={home === "desktop"}
        openPasswordWindow={requestOwnerPasswordWindowAction.bind(null, "connect")}
        remoteAccess={home === "desktop"
          ? <RemoteAccessSetting assistantName={namedAssistantName(selectedAssistant(app))} assistantReach={selectedAssistant(app)?.runsOn === "internet" ? "internet" : undefined} home={home} />
          : undefined}
      />
    </RecordroomShellWithPalette>
  );
}
