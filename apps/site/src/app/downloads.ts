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
/** Apple's own steps for opening an app macOS blocks ("Safely open apps on your Mac"). */
const OPEN_UNSIGNED = "https://support.apple.com/en-us/102445";

/** Where the Worker answers for a release's file: this, then the file's name (edge/releases.ts). */
export const DOWNLOAD_PATH = "/download/";

export const INSTALLERS = ["macApple", "macIntel", "windows", "linuxDeb", "linuxAppImage"] as const;
export type Installer = (typeof INSTALLERS)[number];

/** One file of the release. `signed` is about the Mac files: signed and notarized, so macOS opens them. */
export interface ReleaseFile {
  readonly url: string;
  readonly signed?: boolean;
}

/** The installers the latest release has; one it lacks is absent. */
export type Downloads = Readonly<Partial<Record<Installer, ReleaseFile>>>;

/** /downloads.json as the page may use it: only our installers, only this site's download addresses. Null when it is not that. */
export function readDownloads(value: unknown): Downloads | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const files: Partial<Record<Installer, ReleaseFile>> = {};
  for (const name of INSTALLERS) {
    const file = (value as Record<string, { url?: unknown; signed?: unknown } | undefined>)[name];
    if (typeof file?.url !== "string" || !file.url.startsWith(DOWNLOAD_PATH)) continue;
    files[name] = { signed: file.signed === true, url: file.url };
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

const FREE = "Free and open source.";
const ANYWHERE = [`${FREE} Runs on your computer or your own server.`] as const;

/** `intel` is whether the browser says this Mac has an Intel chip (saysIntel). `files` is null until the Worker has answered, and when it cannot. */
export function offerFor(device: Device | null, intel: boolean, files: Downloads | null): Offer {
  if (device === "phone") {
    // An installer is no use here. The link travels to the computer instead: by the phone's share sheet (download-link.tsx), or by mail.
    return { button: { href: `mailto:?subject=DataConnect&body=${encodeURIComponent(SITE)}`, label: "Send link to your computer" }, line: ANYWHERE };
  }
  if (device === null || files === null) return { button: { href: RELEASES, label: device ? `Download for ${device}` : "Download DataConnect" }, line: ANYWHERE };

  const button = (file: { url: string } | undefined): Link => (file ? { href: file.url, label: `Download for ${device}` } : { href: RELEASES, label: "See all downloads" });

  if (device === "Mac") {
    const [main, other] = intel ? [files.macIntel, files.macApple] : [files.macApple, files.macIntel];
    const line: (string | Link)[] = [main ? `${FREE} For ${intel ? "Intel" : "Apple chip"} Macs.` : FREE];
    if (other) line.push({ href: other.url, label: intel ? "Get the Apple chip version" : "Get the Intel version" });
    // macOS blocks a file that is not signed: Apple's own page says how to open it.
    const offered = main ?? other;
    if (offered && !offered.signed) line.push({ href: OPEN_UNSIGNED, label: "How to open it" });
    return { button: button(main), line: main || other ? line : ANYWHERE };
  }
  if (device === "Linux") {
    if (files.linuxDeb && files.linuxAppImage) return { button: button(files.linuxDeb), line: [`${FREE} For Debian and Ubuntu.`, { href: files.linuxAppImage.url, label: "Get the AppImage" }] };
    return { button: button(files.linuxDeb ?? files.linuxAppImage), line: ANYWHERE };
  }
  return { button: button(files.windows), line: ANYWHERE };
}
