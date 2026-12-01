// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { RecordroomShellWithPalette } from "../components/recordroom-shell-with-palette.tsx";
import { RemoteAccessSetting } from "../settings/remote-access-setting.tsx";
import { loadConnect } from "./load-connect.ts";
import { RefreshConnect } from "./refresh-connect.tsx";
export const dynamic = "force-dynamic";
export default async function ConnectPage({ searchParams }: { searchParams: Promise<{ demo?: string; app?: string }> }) {
  const { demo, app } = await searchParams;
  const model = await loadConnect(demo, app);
  return (
    <RecordroomShellWithPalette showLiveStatus={false}>
      <RefreshConnect
        appId={app}
        initial={model}
        key={app || "chooser"}
        practice={process.env.NODE_ENV !== "production" && Boolean(demo)}
        remoteAccess={<RemoteAccessSetting />}
      />
    </RecordroomShellWithPalette>
  );
}
