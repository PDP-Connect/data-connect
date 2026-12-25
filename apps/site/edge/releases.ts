// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Read which installers the latest release has. GitHub's API allows 60 anonymous requests an hour from one address, which a Worker shares with
// others and an office shares among its visitors, so this asks the public release addresses instead: /releases/latest redirects to the
// release's tag, and a file's address redirects when the file exists and answers 404 when it does not. Where it redirects to says the file's size.

import { DOWNLOAD_PATH, type Downloads, type Installer, type ReleaseFile, RELEASES as LATEST } from "../src/app/downloads.ts";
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

/** Where a file's address leads, or null when the release has no such file. */
async function find(fetchFn: FetchFn, url: string): Promise<string | null> {
  const { headers, status } = await ask(fetchFn, url);
  if (status === 302) return headers.get("Location") ?? "";
  if (status === 404) return null;
  // Anything else (a limit, an outage) says nothing about the file.
  throw new Error(`releases: ${url} answered ${status}`);
}

/** The size GitHub gives for the file at `location`. Absent when it gives none: the page then says no size, and the file is still offered. */
async function sizeAt(fetchFn: FetchFn, location: string): Promise<Pick<ReleaseFile, "size">> {
  try {
    const { headers, ok } = await ask(fetchFn, location);
    const size = Number(headers.get("Content-Length"));
    return ok && size > 0 ? { size } : {};
  } catch {
    return {};
  }
}

export async function fetchDownloads(fetchFn: FetchFn): Promise<Downloads> {
  const latest = (await ask(fetchFn, LATEST)).headers.get("Location") ?? "";
  const version = /\/releases\/tag\/v(\d+\.\d+\.\d+)$/.exec(latest)?.[1];
  if (!version) throw new Error("releases: no latest release");
  const read = async (name: string): Promise<ReleaseFile | null> => {
    const location = await find(fetchFn, address(version, name));
    return location === null ? null : { url: `${DOWNLOAD_PATH}DataConnect_${version}_${name}`, ...(await sizeAt(fetchFn, location)) };
  };

  const found = await Promise.all(
    Object.entries(NAMES).map(async ([installer, name]) => {
      const mac = name.endsWith(".dmg");
      const signed = mac ? await read(signedName(name)) : null;
      if (signed) return [[installer, { ...signed, signed: true }]];
      const file = await read(name);
      return file ? [[installer, mac ? { ...file, signed: false } : file]] : [];
    }),
  );
  return Object.fromEntries(found.flat());
}

const FILES = new Set(Object.values(NAMES).flatMap((name) => [name, signedName(name)]));

/**
 * Where a download address of this site leads now: the file, or the latest release's page when the file has gone since the page was opened or GitHub
 * does not say. Null when the address names none of our files.
 */
export async function downloadTarget(fetchFn: FetchFn, pathname: string): Promise<string | null> {
  const [, version, name] = /^\/download\/DataConnect_(\d+\.\d+\.\d+)_([\w.-]+)$/.exec(pathname) ?? [];
  if (!version || !name || !FILES.has(name)) return null;
  const file = address(version, name);
  return (await find(fetchFn, file).catch(() => null)) === null ? LATEST : file;
}
