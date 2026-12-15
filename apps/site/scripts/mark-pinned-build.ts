// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Runs after `next build` (package.json "build"). In both modes it first checks the export and fails the build, writing nothing, if anything in it is not
// a kind of file the site publishes (see unexpectedFilesUnder): working notes live in apps/site/notes/, never in public/. Then, with SITE_PINNED_CATALOG=1,
// it makes the export a preview build: it writes the pinned catalog over out/catalog.json (so a static host and the Worker both answer the catalog the page
// was built from) and writes the marker out/preview-build.json, which the Worker reads to refuse the build unless the password gate is on. Without the
// setting it writes nothing.

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { isPinnedBuild, PREVIEW_MARKER_PATH, previewMarker } from "../src/app/catalog-source.ts";

/** The files a build with this setting adds to its export, as [path in the export, text]. None unless the setting is exactly on. */
export function previewFiles(setting: string | undefined, pinnedText: string): [string, string][] {
  if (!isPinnedBuild(setting)) return [];
  const commit = (JSON.parse(pinnedText) as { pinned_from?: { commit?: unknown } }).pinned_from?.commit;
  if (typeof commit !== "string") throw new Error("pinned/catalog.json does not say which commit it was made from");
  return [["/catalog.json", pinnedText], [PREVIEW_MARKER_PATH, previewMarker(commit)]];
}

/** The kinds of file a visitor is meant to get from the site, by extension: pictures, fonts, scripts, styles and pages. */
const PUBLISHED_EXTENSIONS: ReadonlySet<string> = new Set([".html", ".js", ".css", ".png", ".jpg", ".jpeg", ".webp", ".avif", ".gif", ".svg", ".ico", ".woff", ".woff2", ".ttf", ".otf"]);

/** The only data files of the site's own, by path in the export. */
const PUBLISHED_DATA: ReadonlySet<string> = new Set(["catalog.json", "preview-build.json", "shots/shots.json", "shots/drift-baseline.json"]);

/**
 * Whether a file in the export is one the site publishes, by its path (relative, with "/") and the paths of the files beside it: a page, a picture, a font,
 * a script, a style; one of the site's data files (PUBLISHED_DATA); or one of the framework's own data files, a `.txt` that is either named `__next.*` or
 * is the data of a page (`index.txt` beside `index.html`). Anything else, a note in any format included, is not.
 */
export function isPublishedFile(path: string, siblings: ReadonlySet<string>): boolean {
  const extension = extname(path).toLowerCase();
  if (PUBLISHED_EXTENSIONS.has(extension)) return true;
  if (extension === ".json") return PUBLISHED_DATA.has(path);
  if (extension === ".txt") return basename(path).startsWith("__next.") || siblings.has(`${path.slice(0, -extension.length)}.html`);
  return false;
}

/** Every file under a folder that is not a kind the site publishes (isPublishedFile), as paths relative to it. Such a file would be published at its address. */
export function unexpectedFilesUnder(root: string): string[] {
  const all: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      else all.push(path);
    }
  };
  if (existsSync(root)) walk("");
  const siblings = new Set(all);
  return all.filter((path) => !isPublishedFile(path, siblings));
}

/**
 * Check the export, then (only when it is clean) add what a preview build adds. Returns what is wrong, as lines to print, and the paths written. Nothing is
 * written when anything is wrong, so a failed build leaves no half-marked export.
 */
export function prepareExport(root: string, setting: string | undefined, pinnedText: string): { problems: string[]; written: string[] } {
  const stray = unexpectedFilesUnder(root);
  if (stray.length > 0) {
    return { problems: [`the export holds files the site does not publish, which would be published at their addresses: ${stray.map((path) => `out/${path}`).join(", ")} (working notes belong in apps/site/notes/, not public/)`], written: [] };
  }
  const files = previewFiles(setting, pinnedText);
  for (const [path, text] of files) writeFileSync(join(root, path), text);
  return { problems: [], written: files.map(([path]) => path) };
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  const root = new URL("../out", import.meta.url).pathname;
  const { problems, written } = prepareExport(root, process.env.SITE_PINNED_CATALOG, readFileSync(new URL("../pinned/catalog.json", import.meta.url), "utf8"));
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exitCode = 1;
  else console.log(written.length > 0 ? `preview build: wrote ${written.map((path) => `out${path}`).join(" and ")}` : "ordinary build: nothing added");
}
