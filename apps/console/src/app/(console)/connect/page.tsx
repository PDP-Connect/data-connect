// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { RecordroomShellWithPalette } from "../components/recordroom-shell-with-palette.tsx";
import { RemoteAccessSetting } from "../settings/remote-access-setting.tsx";
import { ServerRemoteAccess } from "../settings/server-remote-access.tsx";
import { isManagedDesktopHost } from "../settings/settings-host.ts";
import { loadConnect } from "./load-connect.ts";
import { RefreshConnect } from "./refresh-connect.tsx";
export const dynamic = "force-dynamic";
export default async function ConnectPage({ searchParams }: { searchParams: Promise<{ demo?: string; app?: string; request?: string }> }) {
  const { demo, app, request } = await searchParams;
  const model = await loadConnect(demo, app, request);
  return (
    <RecordroomShellWithPalette showLiveStatus={false}>
      <RefreshConnect
        appId={app}
        requestId={request}
        initial={model}
        key={`${app || "chooser"}:${request || ""}`}
        practice={process.env.NODE_ENV !== "production" && Boolean(demo)}
        remoteAccess={isManagedDesktopHost(null) ? <RemoteAccessSetting /> : <ServerRemoteAccess address={null} />}
      />
    </RecordroomShellWithPalette>
  );
}
