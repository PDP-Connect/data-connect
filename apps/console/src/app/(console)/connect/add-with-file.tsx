// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";
import Link from "next/link";
import { buttonClass } from "../components/button.tsx";
import { Disclosure } from "../components/disclosure.tsx";
import { OpenExternalLink } from "../components/open-external-link.tsx";
import { useDesktopWebview } from "../components/use-desktop-webview.ts";

const FILE = "DataConnect.mcpb";
const DOWNLOAD_PATH = `/claude-extension/${FILE}`;
/** The desktop window catches this address, saves the file in Downloads and opens it (src-tauri/src/unified.rs). No page has it. */
const DESKTOP_PATH = "/__desktop/add-to-claude";

export const OPENED_ELSEWHERE = "This needs the DataConnect app. Open this page on the computer where that app runs. The Claude app must be there too.";

/** `get`: where to get the Claude app. The names in “ ” are the ones in Claude's own help, linked as `help`. */
export function AddWithFile({ get, help }: { get: string; help: string | null }) {
  const opensClaude = useDesktopWebview();
  return (
    <>
      <p className="rr-g-second">
        You need the Claude app on this computer. Sign in there first. <OpenExternalLink className="underline" href={get} rel="noreferrer" target="_blank">Get or update the Claude app</OpenExternalLink>
      </p>
      {opensClaude
        ? <a className={buttonClass({ tone: "filled", size: "large" })} href={DESKTOP_PATH}>Add to Claude</a>
        : <a className={buttonClass({ tone: "filled", size: "large" })} download={FILE} href={DOWNLOAD_PATH}>Download for Claude</a>}
      {opensClaude ? null : <p className="rr-g-second">Open {FILE} from your downloads.</p>}
      <p className="rr-g-second">In Claude, press “Install”. Claude may say that it has not verified this extension. It comes from the DataConnect on this computer.</p>
      <p className="rr-g-second">To end its access later, remove it in <Link className="underline" href="/apps">Apps</Link>. Removing the extension in Claude does not end it.</p>
      <Disclosure label={opensClaude ? "Claude did not open?" : "Claude did not open the file?"}><p className="rr-g-second">
        <OpenExternalLink className="underline" href={get} rel="noreferrer" target="_blank">Get or update the Claude app</OpenExternalLink>, then press “{opensClaude ? "Add to Claude" : "Download for Claude"}” again.
      </p><p className="rr-g-second">
        You can also add the file by hand. In Claude, open “Settings” and look for “Extensions”. In some versions it is under “Desktop app”, then “Manage”. Open “Advanced settings” there. Press “Install Extension” and choose {FILE}{opensClaude ? " in your Downloads folder" : ""}.
        If you find no “Extensions”, the organization that manages your Claude has turned them off.
        {help ? <> <OpenExternalLink className="underline" href={help} rel="noreferrer" target="_blank">Claude’s help</OpenExternalLink></> : null}
      </p></Disclosure>
      <p className="rr-g-second"><Link className="underline" href="/connect-an-app?app=claude" prefetch={false}>Use Claude on the web or your phone instead</Link></p>
    </>
  );
}
