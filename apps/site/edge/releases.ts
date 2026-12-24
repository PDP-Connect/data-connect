// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Read which installers the latest release has. GitHub's API allows 60 anonymous requests an hour from one address, which a Worker shares with
// others and an office shares among its visitors, so this asks the public release addresses instead: /releases/latest redirects to the
// release's tag, and a file's address redirects when the file exists and answers 404 when it does not.

import type { Downloads, Installer } from "../src/app/downloads.ts";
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

const ask = (fetchFn: FetchFn, url: string) => fetchFn(url, { method: "HEAD", redirect: "manual" });

async function exists(fetchFn: FetchFn, url: string): Promise<boolean> {
  const { status } = await ask(fetchFn, url);
  if (status === 302) return true;
  if (status === 404) return false;
  // Anything else (a limit, an outage) says nothing about the file.
  throw new Error(`releases: ${url} answered ${status}`);
}

export async function fetchDownloads(fetchFn: FetchFn): Promise<Downloads> {
  const latest = (await ask(fetchFn, `${RELEASES}/latest`)).headers.get("Location") ?? "";
  const version = /\/releases\/tag\/v(\d+\.\d+\.\d+)$/.exec(latest)?.[1];
  if (!version) throw new Error("releases: no latest release");
  const address = (name: string) => `${RELEASES}/download/v${version}/DataConnect_${version}_${name}`;

  const found = await Promise.all(
    Object.entries(NAMES).map(async ([installer, name]) => {
      const url = address(name);
      if (!name.endsWith(".dmg")) return (await exists(fetchFn, url)) ? [[installer, { url }]] : [];
      const signedUrl = address(name.replace(/\.dmg$/, "_signed.dmg"));
      const [signed, unsigned] = await Promise.all([exists(fetchFn, signedUrl), exists(fetchFn, url)]);
      if (signed) return [[installer, { signed: true, url: signedUrl }]];
      return unsigned ? [[installer, { signed: false, url }]] : [];
    }),
  );
  return Object.fromEntries(found.flat());
}
