// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { headers } from "next/headers";
import { canAddToClaudeApp, openedOnThisComputer } from "../../../lib/claude-extension.ts";
import { RecordroomShellWithPalette } from "../components/recordroom-shell-with-palette.tsx";
import { RemoteAccessSetting } from "../settings/remote-access-setting.tsx";
import { requestOwnerPasswordWindowAction } from "../settings/owner-password-first-setup-actions.ts";
import { dataHome } from "../sources/add/data-home.ts";
import { namedAssistantName, selectedAssistant } from "../connect/assistants.ts";
import { readPersonZone } from "../history/server-day.ts";
import { loadConnect } from "../connect/load-connect.ts";
import { RefreshConnect } from "../connect/refresh-connect.tsx";
import { appAccessRemovalNotice } from "../apps/app-action-words.ts";
import { Callout } from "@pdpp/operator-ui/components/primitives";
export const dynamic = "force-dynamic";
export default async function ConnectPage({ searchParams }: { searchParams: Promise<{ demo?: string; app?: string; request?: string; remove_error?: string; access_removed?: string }> }) {
  const { demo, app: asked, request, remove_error: removeError, access_removed: accessRemoved } = await searchParams;
  const removalNotice = appAccessRemovalNotice(removeError);
  const home = dataHome();
  const practice = process.env.NODE_ENV !== "production" && Boolean(demo);
  // Where no app can be added with a file, the address of that way is the plain list.
  const withFile = canAddToClaudeApp();
  const app = selectedAssistant(asked)?.addsWithFile && !withFile ? undefined : asked;
  const model = await loadConnect(demo, app, request);
  const zone = await readPersonZone();
  // The file needs the desktop app: only there can DataConnect prove to the program in it that it is DataConnect.
  const openedHere = withFile && openedOnThisComputer(await headers());
  return (
    <RecordroomShellWithPalette showLiveStatus={false}>
      {removalNotice ? (
        <Callout live="assertive" tone="danger">{removalNotice}</Callout>
      ) : accessRemoved ? (
        <Callout live="polite" tone="neutral">Access removed.</Callout>
      ) : null}
      <RefreshConnect
        appId={app}
        requestId={request}
        initial={model}
        zone={zone}
        key={`${app || "chooser"}:${request || ""}`}
        practice={practice}
        desktop={home === "desktop"}
        openedHere={openedHere}
        openPasswordWindow={requestOwnerPasswordWindowAction}
        remoteAccess={home === "desktop"
          ? <RemoteAccessSetting assistantName={namedAssistantName(selectedAssistant(app))} assistantReach={selectedAssistant(app)?.runsOn === "internet" ? "internet" : undefined}/>
          : undefined}
      />
    </RecordroomShellWithPalette>
  );
}
