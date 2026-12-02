// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { RecordroomShellWithPalette } from "../components/recordroom-shell-with-palette.tsx";
import { RemoteAccessSetting } from "../settings/remote-access-setting.tsx";
import { ServerRemoteAccess } from "../settings/server-remote-access.tsx";
import { dataHome } from "../sources/add/data-home.ts";
import { namedAssistantName, selectedAssistant } from "./assistants.ts";
import { loadConnect } from "./load-connect.ts";
import { RefreshConnect } from "./refresh-connect.tsx";
export const dynamic = "force-dynamic";
export default async function ConnectPage({ searchParams }: { searchParams: Promise<{ demo?: string; app?: string; request?: string }> }) {
  const { demo, app, request } = await searchParams;
  const model = await loadConnect(demo, app, request);
  const home = dataHome();
  return (
    <RecordroomShellWithPalette showLiveStatus={false}>
      <RefreshConnect
        appId={app}
        requestId={request}
        initial={model}
        key={`${app || "chooser"}:${request || ""}`}
        practice={process.env.NODE_ENV !== "production" && Boolean(demo)}
        remoteAccess={home === "desktop"
          ? <RemoteAccessSetting assistantName={namedAssistantName(selectedAssistant(app))} home={home} />
          : <ServerRemoteAccess address={null} />}
      />
    </RecordroomShellWithPalette>
  );
}
