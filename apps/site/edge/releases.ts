// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Read which installers the latest release has. GitHub's API allows 60 anonymous requests an hour from one address, which a Worker shares with
// others and an office shares among its visitors, so this asks the public release addresses instead: /releases/latest redirects to the
// release's tag, and a file's address redirects when the file exists and answers 404 when it does not.

import { DOWNLOAD_PATH, type Downloads, type Installer, RELEASES as LATEST } from "../src/app/downloads.ts";
import type { FetchFn } from "./registry.ts";

const RELEASES = "https://github.com/PDP-Connect/data-connect/releases";

/** The file names .github/workflows/release.yml publishes. The signing run adds a Mac file's signed copy under the same name with `_signed` before `.dmg`. */
const NAMES: Readonly<Record<Installer, string>> = {
  linuxAppImage: "amd64.AppImage",
  linuxDeb: "amd64.deb",
  macApple: "aarch64.dmg",
  macIntel: "x86_64.dmg",
  windows: "x64-setup.exe",
};

const signedName = (name: string) => name.replace(/\.dmg$/, "_signed.dmg");

const ask = (fetchFn: FetchFn, url: string) => fetchFn(url, { method: "HEAD", redirect: "manual" });

const address = (version: string, name: string) => `${RELEASES}/download/v${version}/DataConnect_${version}_${name}`;

async function exists(fetchFn: FetchFn, url: string): Promise<boolean> {
  const { status } = await ask(fetchFn, url);
  if (status === 302) return true;
  if (status === 404) return false;
  // Anything else (a limit, an outage) says nothing about the file.
  throw new Error(`releases: ${url} answered ${status}`);
}

export async function fetchDownloads(fetchFn: FetchFn): Promise<Downloads> {
  const latest = (await ask(fetchFn, LATEST)).headers.get("Location") ?? "";
  const version = /\/releases\/tag\/v(\d+\.\d+\.\d+)$/.exec(latest)?.[1];
  if (!version) throw new Error("releases: no latest release");
  const has = (name: string) => exists(fetchFn, address(version, name));
  const url = (name: string) => `${DOWNLOAD_PATH}DataConnect_${version}_${name}`;

  const found = await Promise.all(
    Object.entries(NAMES).map(async ([installer, name]) => {
      if (!name.endsWith(".dmg")) return (await has(name)) ? [[installer, { url: url(name) }]] : [];
      if (await has(signedName(name))) return [[installer, { signed: true, url: url(signedName(name)) }]];
      return (await has(name)) ? [[installer, { signed: false, url: url(name) }]] : [];
    }),
  );
  return Object.fromEntries(found.flat());
}

const FILES = new Set(Object.values(NAMES).flatMap((name) => [name, signedName(name)]));

/**
 * Where a download address of this site leads now: the file, or the latest release's page when the file has gone since the page was opened.
 * Null when the address names none of our files. When GitHub does not say, the file: the page only links files it was told exist.
 */
export async function downloadTarget(fetchFn: FetchFn, pathname: string): Promise<string | null> {
  const [, version, name] = /^\/download\/DataConnect_(\d+\.\d+\.\d+)_([\w.-]+)$/.exec(pathname) ?? [];
  if (!version || !name || !FILES.has(name)) return null;
  const file = address(version, name);
  return (await exists(fetchFn, file).catch(() => true)) ? file : LATEST;
}
