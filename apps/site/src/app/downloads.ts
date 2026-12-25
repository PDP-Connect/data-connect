// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Which file the download button gives, and the line of words under it. The Worker says which installers the latest release has (/downloads.json,
// edge/releases.ts); the choice is made here, from that and the visitor's device. A file is offered only when the release has it. When it does not,
// or the Worker cannot tell, the button goes to the release's own page, which always exists. A file's address is on this site: the Worker looks again
// when it is followed, so a page left open never leads to a file that has since gone.

import type { Device } from "./device.ts";

const REPO = "https://github.com/PDP-Connect/data-connect";
export const RELEASES = `${REPO}/releases/latest`;
const SITE = "https://dataconnectapp.com";
/** The README's steps for opening an app macOS blocks. */
const OPEN_UNSIGNED = `${REPO}#download-the-desktop-app`;

/** Where the Worker answers for a release's file: this, then the file's name (edge/releases.ts). */
export const DOWNLOAD_PATH = "/download/";

export const INSTALLERS = ["macApple", "macIntel", "windows", "linuxDeb", "linuxAppImage"] as const;
export type Installer = (typeof INSTALLERS)[number];

/** The installers the latest release has; one it lacks is absent. `signed` is about the Mac files: signed and notarized, so macOS opens them. */
export type Downloads = Readonly<Partial<Record<Installer, { readonly url: string; readonly signed?: boolean }>>>;

/** /downloads.json as the page may use it: only our installers, only this site's download addresses. Null when it is not that. */
export function readDownloads(value: unknown): Downloads | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const files: Partial<Record<Installer, { url: string; signed: boolean }>> = {};
  for (const name of INSTALLERS) {
    const file = (value as Record<string, { url?: unknown; signed?: unknown } | undefined>)[name];
    if (typeof file?.url === "string" && file.url.startsWith(DOWNLOAD_PATH)) files[name] = { signed: file.signed === true, url: file.url };
  }
  return files;
}

export interface Link {
  readonly href: string;
  readonly label: string;
}

export interface Offer {
  readonly button: Link;
  /** The line under the button: words, and links among them. */
  readonly line: readonly (string | Link)[];
}

const ANY_COMPUTER = "For Mac, Windows and Linux computers.";

/** `intel` is whether the browser says this Mac has an Intel chip (saysIntel). `files` is null until the Worker has answered, and when it cannot. */
export function offerFor(device: Device | null, intel: boolean, files: Downloads | null): Offer {
  if (device === "phone") {
    // An installer is no use here. The link travels to the computer instead: by the phone's share sheet (download-link.tsx), or by mail.
    return { button: { href: `mailto:?subject=DataConnect&body=${encodeURIComponent(SITE)}`, label: "Send link to your computer" }, line: [ANY_COMPUTER] };
  }
  if (device === null || files === null) return { button: { href: RELEASES, label: device ? `Download for ${device}` : "Download DataConnect" }, line: [ANY_COMPUTER] };

  const button = (file: { url: string } | undefined): Link => (file ? { href: file.url, label: `Download for ${device}` } : { href: RELEASES, label: "See all downloads" });

  if (device === "Mac") {
    const [main, other] = intel ? [files.macIntel, files.macApple] : [files.macApple, files.macIntel];
    const line: (string | Link)[] = [];
    if (main) line.push(intel ? "For Macs with an Intel chip, macOS 13.5 or later." : "For Macs with an Apple chip (M1 or later), macOS 13.5 or later.");
    if (other) {
      const label = intel ? "Download for Apple chip" : "Download for Intel";
      line.push({ href: other.url, label: main?.signed && !other.signed ? `${label} (not signed yet)` : label });
    }
    const offered = main ?? other;
    if (offered && !offered.signed) line.push("This version isn’t signed yet, so macOS will block it at first.", { href: OPEN_UNSIGNED, label: "How to open it" });
    return { button: button(main), line: line.length > 0 ? line : [ANY_COMPUTER] };
  }
  if (device === "Linux") {
    if (files.linuxDeb && files.linuxAppImage) return { button: button(files.linuxDeb), line: ["For Debian and Ubuntu.", { href: files.linuxAppImage.url, label: "Download the AppImage" }] };
    return { button: button(files.linuxDeb ?? files.linuxAppImage), line: [ANY_COMPUTER] };
  }
  return { button: button(files.windows), line: files.windows ? ["Also for Mac and Linux.", { href: RELEASES, label: "See all downloads" }] : [ANY_COMPUTER] };
}
