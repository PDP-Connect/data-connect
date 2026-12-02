// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { RecordroomShellWithPalette } from "../components/recordroom-shell-with-palette.tsx";
import { RemoteAccessSetting } from "../settings/remote-access-setting.tsx";
import { dataHome } from "../sources/add/data-home.ts";
import { namedAssistantName, selectedAssistant } from "./assistants.ts";
import { loadConnect } from "./load-connect.ts";
import { loadServerAddress } from "./load-server-address.ts";
import { RefreshConnect } from "./refresh-connect.tsx";
export const dynamic = "force-dynamic";
export default async function ConnectPage({ searchParams }: { searchParams: Promise<{ demo?: string; app?: string; request?: string }> }) {
  const { demo, app, request } = await searchParams;
  const home = dataHome();
  const practice = process.env.NODE_ENV !== "production" && Boolean(demo);
  const [model, serverAddress] = await Promise.all([
    loadConnect(demo, app, request),
    home === "server" && !practice ? loadServerAddress() : undefined,
  ]);
  return (
    <RecordroomShellWithPalette showLiveStatus={false}>
      <RefreshConnect
        appId={app}
        requestId={request}
        initial={{ ...model, serverAddress }}
        key={`${app || "chooser"}:${request || ""}`}
        practice={practice}
        remoteAccess={home === "desktop"
          ? <RemoteAccessSetting assistantName={namedAssistantName(selectedAssistant(app))} home={home} />
          : undefined}
      />
    </RecordroomShellWithPalette>
  );
}
