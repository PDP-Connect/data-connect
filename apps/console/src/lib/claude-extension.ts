// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readFile } from "node:fs/promises";
import path from "node:path";
import { askFromThisComputer } from "pdpp-reference-implementation/this-computer-question";
import { isThisDeviceHost } from "pdpp-reference-implementation/this-device-host";
import { getAsInternalUrl, referenceFetch } from "../app/(console)/lib/owner-token.ts";
import { zipOf } from "./zip.ts";

const PROGRAM = "dataconnect.mjs";
/**
 * The console runs from its own folder in development, in the server image and in the desktop app. Each file is named in
 * full: from a folder name alone the build would copy everything in that folder into the product.
 */
const PROGRAM_FILE = path.join(process.cwd(), "claude-extension", "dataconnect.mjs");
const ICON_FILE = path.join(process.cwd(), "claude-extension", "icon.png");

/** Whether the page was opened on the computer DataConnect runs on. */
export function openedOnThisComputer(headers: Pick<Headers, "get">): boolean {
  // A proxy in front of DataConnect may ask for `localhost` and give the address the person opened in the other header.
  const host = headers.get("x-forwarded-host") ?? headers.get("host");
  const url = host ? URL.parse(`http://${host}`) : null;
  return url !== null && url.host === host?.toLowerCase() && isThisDeviceHost(url.hostname);
}

/** What the program in the file needs to find DataConnect and to know it again: its port, and its public key. */
export interface ThisComputer {
  readonly key: string;
  readonly port: number;
}

/**
 * Whether Claude's desktop app can be added with a file: only from DataConnect's desktop app, and only on a Mac.
 * PDPP_DESKTOP_PLATFORM is for the picture checks, which run on Linux and show what a Mac shows.
 */
export const canAddToClaudeApp = (): boolean =>
  process.env.PDPP_MANAGED_DESKTOP_HOST === "1" && (process.env.PDPP_DESKTOP_PLATFORM ?? process.platform) === "darwin";

/**
 * Asks the server, which sees on what port these pages answer. Null where the file cannot be used, or when the
 * server cannot prove the port to that program: only the desktop app's server can.
 */
export async function claudeDesktopOffer(): Promise<ThisComputer | null> {
  if (!canAddToClaudeApp()) return null;
  const response = await askFromThisComputer((ask) => referenceFetch(`${getAsInternalUrl()}/owner/this-computer`, {
    body: JSON.stringify({ ask }),
    cache: "no-store",
    headers: { "content-type": "application/json" },
    method: "POST",
  }));
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`the address on this computer could not be read (${response.status})`);
  const { port, public_key: key } = (await response.json()) as Record<string, unknown>;
  if (!Number.isInteger(port) || typeof key !== "string") throw new Error("the address on this computer could not be read");
  return { key, port: port as number };
}

/**
 * The file that adds DataConnect to Claude's desktop app: a zip with a manifest, one program and an icon
 * (https://github.com/modelcontextprotocol/mcpb/blob/main/MANIFEST.md, version 0.3). It holds no secret: the key is the public one.
 */
export async function claudeExtension({ key, port }: ThisComputer, version: string): Promise<Buffer> {
  const [program, icon] = await Promise.all([readFile(PROGRAM_FILE), readFile(ICON_FILE)]);
  const manifest = {
    manifest_version: "0.3",
    name: "dataconnect",
    display_name: "DataConnect",
    version,
    description: "Lets Claude read the records you allow from the DataConnect on this computer.",
    author: { name: "PDP-Connect", url: "https://dataconnectapp.com" },
    homepage: "https://dataconnectapp.com",
    license: "Apache-2.0",
    icon: "icon.png",
    server: {
      type: "node",
      entry_point: PROGRAM,
      mcp_config: { command: "node", args: [`\${__dirname}/${PROGRAM}`, `http://127.0.0.1:${port}/mcp`, version, key] },
    },
    // DataConnect names its tools itself, and only after the person allowed access.
    tools_generated: true,
    compatibility: { platforms: ["darwin"], runtimes: { node: ">=18.0.0" } },
  };
  return zipOf({ "manifest.json": Buffer.from(JSON.stringify(manifest, null, 2)), [PROGRAM]: program, "icon.png": icon });
}
