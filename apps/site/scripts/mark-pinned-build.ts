// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Runs after `next build` (package.json "build"). With SITE_PINNED_CATALOG=1 it makes the export a preview build: it writes the pinned
// catalog over out/catalog.json (so a static host and the Worker both answer the catalog the page was built from) and writes the marker
// out/preview-build.json, which the Worker reads to refuse the build unless the password gate is on. Without the setting it writes nothing.
// In both modes it then fails the build if the export holds a working note (any .md file): notes live in apps/site/notes/, never in public/.

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isPinnedBuild, PREVIEW_MARKER_PATH, previewMarker } from "../src/app/catalog-source.ts";

/** The files a build with this setting adds to its export, as [path in the export, text]. None unless the setting is exactly on. */
export function previewFiles(setting: string | undefined, pinnedText: string): [string, string][] {
  if (!isPinnedBuild(setting)) return [];
  const commit = (JSON.parse(pinnedText) as { pinned_from?: { commit?: unknown } }).pinned_from?.commit;
  if (typeof commit !== "string") throw new Error("pinned/catalog.json does not say which commit it was made from");
  return [["/catalog.json", pinnedText], [PREVIEW_MARKER_PATH, previewMarker(commit)]];
}

/** Every .md file under a folder, as paths relative to it. A working note in the export would be published at its address. */
export function markdownFilesUnder(root: string, dir = ""): string[] {
  if (!existsSync(join(root, dir))) return [];
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? markdownFilesUnder(root, path) : /\.md$/i.test(entry.name) ? [path] : [];
  });
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  const files = previewFiles(process.env.SITE_PINNED_CATALOG, readFileSync(new URL("../pinned/catalog.json", import.meta.url), "utf8"));
  for (const [path, text] of files) writeFileSync(new URL(`../out${path}`, import.meta.url), text);
  const notes = markdownFilesUnder(new URL("../out", import.meta.url).pathname);
  if (notes.length > 0) {
    console.error(`the export holds working notes, which must not be published: ${notes.map((path) => `out/${path}`).join(", ")} (move them out of public/)`);
    process.exitCode = 1;
  }
  console.log(files.length > 0 ? `preview build: wrote ${files.map(([path]) => `out${path}`).join(" and ")}` : "ordinary build: nothing added");
}
