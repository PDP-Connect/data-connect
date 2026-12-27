// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Read which installers to give. GitHub's API allows 60 anonymous requests an hour from one address, which a Worker shares with
// others and an office shares among its visitors, so this asks the public release addresses instead: /releases/latest redirects to the
// release's tag, a file's address redirects when the file exists and answers 404 when it does not. Only when the latest
// release has no signed Mac files does it ask the API for the releases before it: the public feed does not say which of them are pre-releases.
//
// A Mac gets signed files only: macOS blocks the others. New releases become Latest only once signed. If a legacy Latest lacks signed Mac files, a Mac
// gets those of the newest earlier full release that has them.

import { deviceOf } from "../src/app/device.ts";
import { DOWNLOAD_PATH, type Downloads, type Installer, INSTALLERS, LATEST_DOWNLOAD, type ReleaseFile, RELEASES as LATEST } from "../src/app/downloads.ts";
import type { FetchFn } from "./registry.ts";

const RELEASES = "https://github.com/PDP-Connect/data-connect/releases";

/** The file names .github/workflows/release.yml publishes, and for a Mac those scripts/publish-signed-macos.mjs adds to the same release. */
const NAMES: Readonly<Record<Installer, string>> = {
  linuxAppImage: "amd64.AppImage",
  linuxDeb: "amd64.deb",
  macApple: "aarch64_signed.dmg",
  macIntel: "x86_64_signed.dmg",
  windows: "x64-setup.exe",
};

/** The unsigned Mac files, which a page opened before this rule may still link to: each leads to the signed one for its chip. */
const UNSIGNED: Readonly<Record<string, Installer>> = { "aarch64.dmg": "macApple", "x86_64.dmg": "macIntel" };

const ask = (fetchFn: FetchFn, url: string) => fetchFn(url, { method: "HEAD", redirect: "manual" });

const address = (version: string, name: string) => `${RELEASES}/download/v${version}/DataConnect_${version}_${name}`;

/** Whether a release has a file. */
async function has(fetchFn: FetchFn, version: string, name: string): Promise<boolean> {
  const url = address(version, name);
  const { status } = await ask(fetchFn, url);
  if (status === 302) return true;
  if (status === 404) return false;
  // Anything else (a limit, an outage) says nothing about the file.
  throw new Error(`releases: ${url} answered ${status}`);
}

/** The installers among these that one release has. */
async function filesOf(fetchFn: FetchFn, version: string, installers: readonly Installer[]): Promise<Downloads> {
  const found = await Promise.all(
    installers.map(async (installer): Promise<[Installer, ReleaseFile][]> => {
      const name = NAMES[installer];
      return (await has(fetchFn, version, name)) ? [[installer, { url: `${DOWNLOAD_PATH}DataConnect_${version}_${name}` }]] : [];
    }),
  );
  return Object.fromEntries(found.flat());
}

const byVersion = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });

/** The app's full releases before this one, newest first. The fallback is
 * exceptional: the ordinary signed Latest path never spends an API request. */
async function releasesBefore(fetchFn: FetchFn, version: string): Promise<string[]> {
  const response = await fetchFn("https://api.github.com/repos/PDP-Connect/data-connect/releases?per_page=30");
  if (!response.ok) throw new Error(`releases: the history API answered ${response.status}`);
  const releases = await response.json() as { tag_name: string; draft: boolean; prerelease: boolean }[];
  const versions = releases.flatMap(({ tag_name, draft, prerelease }) =>
    draft === false && prerelease === false && /^v\d+\.\d+\.\d+$/.test(tag_name) ? [tag_name.slice(1)] : []);
  return versions.filter((found) => byVersion(found, version) < 0).sort(byVersion).reverse();
}

/** Both signed Mac files of the newest release that has both, so the two chips are always offered the same version. */
async function macFiles(fetchFn: FetchFn, latest: string): Promise<Downloads> {
  const signed = async (version: string) => {
    const files = await filesOf(fetchFn, version, ["macApple", "macIntel"]);
    return files.macApple && files.macIntel ? files : null;
  };
  const current = await signed(latest);
  if (current) return current;
  for (const version of await releasesBefore(fetchFn, latest)) {
    const files = await signed(version);
    if (files) return files;
  }
  return {};
}

const isMac = (installer: Installer) => installer === "macApple" || installer === "macIntel";

/** The files to give for these installers. Only what they need is asked, so a Mac file GitHub says nothing about does not cost a Windows visitor theirs. */
export async function fetchDownloads(fetchFn: FetchFn, installers: readonly Installer[] = INSTALLERS): Promise<Downloads> {
  const location = (await ask(fetchFn, LATEST)).headers.get("Location") ?? "";
  const latest = /\/releases\/tag\/v(\d+\.\d+\.\d+)$/.exec(location)?.[1];
  if (!latest) throw new Error("releases: no latest release");
  const [others, mac] = await Promise.all([filesOf(fetchFn, latest, installers.filter((installer) => !isMac(installer))), installers.some(isMac) ? macFiles(fetchFn, latest) : {}]);
  return { ...others, ...mac };
}

/** The installers for the computer a browser says it is on, first choice first. A Mac's chip is not in what it says, so it gets the Apple chip's. */
const FOR_DEVICE = { Linux: ["linuxDeb", "linuxAppImage"], Mac: ["macApple"], Windows: ["windows"] } as const;

/** Where the first of these installers is now, or the latest release's page when there is none or GitHub does not say. */
async function current(fetchFn: FetchFn, installers: readonly Installer[]): Promise<string> {
  const files = await fetchDownloads(fetchFn, installers).catch((): Downloads => ({}));
  const url = installers.map((installer) => files[installer]?.url).find((found) => found !== undefined);
  const [, version, name] = FILE.exec(url ?? "") ?? [];
  return version && name ? address(version, name) : LATEST;
}

const FILE = /^\/download\/DataConnect_(\d+\.\d+\.\d+)_([\w.-]+)$/;

/**
 * Where a download address of this site leads now. LATEST_DOWNLOAD leads to the file for the visitor's computer, and a phone back to the page, which
 * has something for it. A file's own address leads to that file, or when it has gone since the page was opened to the one that took its place.
 * Null when the address names none of our files.
 */
export async function downloadTarget(fetchFn: FetchFn, pathname: string, userAgent: string): Promise<string | null> {
  if (pathname === LATEST_DOWNLOAD) {
    const device = deviceOf(userAgent, 0);
    if (device === "phone") return "/";
    return device ? current(fetchFn, FOR_DEVICE[device]) : LATEST;
  }
  const [, version, name] = FILE.exec(pathname) ?? [];
  if (!version || !name) return null;
  const unsigned = Object.hasOwn(UNSIGNED, name) ? UNSIGNED[name] : undefined;
  if (unsigned) return current(fetchFn, [unsigned]);
  const installer = (Object.keys(NAMES) as Installer[]).find((key) => NAMES[key] === name);
  if (!installer) return null;
  return (await has(fetchFn, version, name).catch(() => false)) ? address(version, name) : current(fetchFn, [installer]);
}
