// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Which file the download button gives, and the line of words under it. The Worker says which installers there are (/downloads.json,
// edge/releases.ts: the latest release's, and for a Mac the newest signed ones); the choice is made here, from that and the visitor's device. A file is
// offered only when it exists. When it does not, the button goes to the release's own page, which always exists. Until the Worker has answered, and when it
// cannot, the button goes to LATEST_DOWNLOAD, where the Worker chooses. A file's address is on this site too: the Worker looks again when it is followed,
// so a page left open never leads to a file that has since gone.

import type { Device } from "./device.ts";

const REPO = "https://github.com/PDP-Connect/data-connect";
export const RELEASES = `${REPO}/releases/latest`;
const SITE = "https://dataconnectapp.com";

/** Where the Worker answers for a release's file: this, then the file's name (edge/releases.ts). */
export const DOWNLOAD_PATH = "/download/";
/** Where the Worker gives the file for the computer the visitor's browser says it is on. */
export const LATEST_DOWNLOAD = `${DOWNLOAD_PATH}latest`;

export const INSTALLERS = ["macApple", "macIntel", "windows", "linuxDeb", "linuxAppImage"] as const;
export type Installer = (typeof INSTALLERS)[number];

/** One file of a release. A Mac file is always a signed one. */
export interface ReleaseFile {
  readonly url: string;
}

/** The installers there are; one that does not exist is absent. */
export type Downloads = Readonly<Partial<Record<Installer, ReleaseFile>>>;

/** /downloads.json as the page may use it: only our installers, only this site's download addresses. Null when it is not that. */
export function readDownloads(value: unknown): Downloads | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const files: Partial<Record<Installer, ReleaseFile>> = {};
  for (const name of INSTALLERS) {
    const file = (value as Record<string, { url?: unknown } | undefined>)[name];
    if (typeof file?.url !== "string" || !file.url.startsWith(DOWNLOAD_PATH)) continue;
    files[name] = { url: file.url };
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

/** What the page is served with, before the browser has said which computer this is. */
export const PLAIN: Offer = { button: { href: LATEST_DOWNLOAD, label: "Download DataConnect" }, line: ANYWHERE };

/** `intel` is whether the browser says this Mac has an Intel chip (saysIntel), undefined when it does not tell. `files` is null until the Worker has answered, and when it cannot. */
export function offerFor(device: Device | null, intel: boolean | undefined, files: Downloads | null): Offer {
  if (device === "phone") {
    // An installer is no use here. The link travels to the computer instead: by the phone's share sheet (download-link.tsx), or by mail.
    return { button: { href: `mailto:?subject=DataConnect&body=${encodeURIComponent(SITE)}`, label: "Send link to your computer" }, line: ANYWHERE };
  }
  if (device === null) return { button: { href: RELEASES, label: "Download DataConnect" }, line: ANYWHERE };
  if (files === null) return { button: { href: LATEST_DOWNLOAD, label: `Download for ${device}` }, line: ANYWHERE };

  const button = (file: { url: string } | undefined): Link => (file ? { href: file.url, label: `Download for ${device}` } : { href: RELEASES, label: "See all downloads" });

  if (device === "Mac") {
    const [main, other] = intel ? [files.macIntel, files.macApple] : [files.macApple, files.macIntel];
    const line: (string | Link)[] = [main ? `${FREE} For ${intel ? "Intel" : "Apple chip"} Macs.` : FREE];
    if (main && other && intel === undefined) line.push("Not sure? Apple menu > About This Mac.");
    if (other) line.push({ href: other.url, label: intel ? "Get the Apple chip version" : "Get the Intel version" });
    return { button: button(main), line: main || other ? line : ANYWHERE };
  }
  if (device === "Linux") {
    if (files.linuxDeb && files.linuxAppImage) return { button: button(files.linuxDeb), line: [`${FREE} For Debian and Ubuntu.`, { href: files.linuxAppImage.url, label: "Get the AppImage" }] };
    return { button: button(files.linuxDeb ?? files.linuxAppImage), line: ANYWHERE };
  }
  return { button: button(files.windows), line: ANYWHERE };
}
