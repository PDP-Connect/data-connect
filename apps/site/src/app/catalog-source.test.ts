// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The preview build (SITE_PINNED_CATALOG=1) cannot reach a build made without the setting: the picker returns the published copy unless the setting is exactly "1",
// the marker and the pinned copy are written only by a build with it, and nothing else reads either catalog file.
// Source-level where it can be: no build needed. The same words and files are searched for in a real ordinary build's export by the build checks.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BUILT_WALL } from "./built-catalog.tsx";
import { isPinnedBuild, isPreviewMarker, PREVIEW_MARKER_PATH, pickBuiltCatalog, previewMarker } from "./catalog-source.ts";
import { readCatalog, wallState } from "./catalog.ts";
import { OpeningCount } from "./count-lines.tsx";
import { LIFE_AREAS, SAME_SERVICE } from "./life.ts";
import { markdownFilesUnder, previewFiles } from "../../scripts/mark-pinned-build.ts";

const SITE = join(new URL(import.meta.url).pathname, "../../..");
const read = (path: string) => readFileSync(join(SITE, path), "utf8");
const PUBLISHED = { name: "published" };
const PINNED = { name: "pinned" };

/** Every file under a directory, as paths relative to the site. */
const filesUnder = (dir: string): string[] =>
  readdirSync(join(SITE, dir)).flatMap((name) => {
    const path = join(dir, name);
    return statSync(join(SITE, path)).isDirectory() ? filesUnder(path) : [path];
  });

test("the built catalog is the published copy unless the setting is exactly 1", () => {
  for (const setting of [undefined, "", "0", "true", "yes", "on", " 1", "1 ", "01", "11", "1\n"]) {
    assert.equal(pickBuiltCatalog(setting, PUBLISHED, PINNED), PUBLISHED, JSON.stringify(setting));
    assert.equal(isPinnedBuild(setting), false, JSON.stringify(setting));
  }
  assert.equal(pickBuiltCatalog("1", PUBLISHED, PINNED), PINNED);
  assert.equal(isPinnedBuild("1"), true);
});

test("no page source carries a line saying the page is a preview: a pinned build reads as the released product", () => {
  // Nothing in src, other than the tests, holds the words or the class of the removed line, and its file is gone.
  const sources = filesUnder("src").filter((path) => /\.(tsx?|css)$/.test(path) && !path.endsWith(".test.ts"));
  assert.deepEqual(sources.filter((path) => /Preview: shows|next release|site-preview/.test(read(path))), []);
  assert.equal(existsSync(join(SITE, "src/app/preview-line.tsx")), false);
  // The opening sentence of a pinned build says the count read from the pinned catalog, and no element of the line's class stands above the bar.
  const pinnedCounts = wallState(readCatalog(JSON.parse(read("pinned/catalog.json"))), LIFE_AREAS, SAME_SERVICE).counts;
  const sentence = renderToStaticMarkup(createElement(OpeningCount, { counts: pinnedCounts }));
  // The words a visitor reads: the parts the markup does not hide (the line has a second wording for no service offered, hidden here).
  const visible = sentence.split(/(?=<span [^>]*data-counts=)/).filter((part) => !/^<span [^>]*hidden=""/.test(part)).join("").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  assert.equal(visible, `It works with ${pinnedCounts.offered} services today; ${pinnedCounts.development} more are in development.`);
  assert.doesNotMatch(sentence, /site-preview|Preview/);
  if (isPinnedBuild(process.env.SITE_PINNED_CATALOG)) assert.deepEqual(BUILT_WALL.counts, pinnedCounts);
  const page = read("src/app/(site)/page.tsx");
  assert.match(page, /<div className="site-page">\s*<header className="site-bar">/);
});

test("a pinned build asks for no newer catalog", () => {
  const page = read("src/app/(site)/page.tsx");
  assert.match(page, /follow=\{!PINNED_BUILD\}/);
  assert.match(read("src/app/built-catalog.tsx"), /export const PINNED_BUILD = isPinnedBuild\(process\.env\.SITE_PINNED_CATALOG\);/);
  // live-catalog.tsx stops before it asks when it must not follow, so the shared store is never set.
  const live = read("src/app/live-catalog.tsx");
  assert.ok(live.indexOf("if (!follow) return stop;") > 0 && live.indexOf("if (!follow) return stop;") < live.indexOf('fetch("/catalog.json"'));
});

test("the catalog files are read in one place each: the page's copy by built-catalog.tsx alone, the pinned copy by nothing else in the page or the Worker", () => {
  const readers = [...filesUnder("src"), ...filesUnder("edge")].filter((path) => /\.tsx?$/.test(path) && !path.endsWith(".test.ts") && /catalog\.json/.test(read(path)) && /\bimport\b[^;\n]*catalog\.json/.test(read(path)));
  assert.deepEqual(readers, ["src/app/built-catalog.tsx"]);
  assert.match(read("src/app/built-catalog.tsx"), /pickBuiltCatalog\(process\.env\.SITE_PINNED_CATALOG, publishedCatalog, pinnedCatalog\)/);
});

test("a build without the setting adds nothing to its export, and a build with it adds the pinned catalog and the marker", () => {
  const pinnedText = read("pinned/catalog.json");
  for (const setting of [undefined, "", "0", "true", "11"]) assert.deepEqual(previewFiles(setting, pinnedText), [], JSON.stringify(setting));
  const files = previewFiles("1", pinnedText);
  assert.deepEqual(files.map(([path]) => path), ["/catalog.json", PREVIEW_MARKER_PATH]);
  assert.equal(files[0]?.[1], pinnedText);
  const marker = files[1]?.[1] ?? "";
  assert.ok(isPreviewMarker(marker));
  assert.equal(marker, previewMarker(JSON.parse(pinnedText).pinned_from.commit));
  assert.equal(isPreviewMarker("<html>page</html>"), false);
  assert.equal(isPreviewMarker(JSON.stringify({ kind: "other" })), false);
  assert.equal(isPreviewMarker("null"), false);
  // The only writer of either file is that script, and it writes only what previewFiles returns.
  const script = read("scripts/mark-pinned-build.ts");
  assert.equal(script.match(/writeFileSync\(/g)?.length, 1);
  assert.match(script, /for \(const \[path, text\] of files\) writeFileSync/);
  assert.match(read("package.json"), /"build": "next build --webpack && node --import tsx scripts\/mark-pinned-build\.ts"/);
});

test("neither the pinned copy nor the marker is among the files the export publishes", () => {
  const published = filesUnder("public");
  assert.deepEqual(published.filter((path) => /preview-build|pinned/i.test(path)), []);
  assert.deepEqual(
    published.filter((path) => /\.(json|md|txt|html|svg|css|js)$/.test(path) && /pinned_from|dataconnect-pinned-preview|Preview: shows/.test(read(path))),
    [],
  );
  assert.ok(existsSync(join(SITE, "pinned/catalog.json")) && !existsSync(join(SITE, "public/pinned")), "the pinned copy sits beside public/, not in it");
  // The published copy stays the published copy: it does not say where a pin came from.
  assert.equal("pinned_from" in JSON.parse(read("public/catalog.json")), false);
});

test("the pinned copy is a catalog the page can read, and says where it came from", () => {
  const raw = JSON.parse(read("pinned/catalog.json"));
  const catalog = readCatalog(raw);
  assert.ok(catalog.connectors.length > 0);
  const published = readCatalog(JSON.parse(read("public/catalog.json")));
  // It starts from the published catalog's connectors.
  assert.deepEqual(catalog.connectors.map((connector) => connector.key).filter((key) => !published.connectors.some((entry) => entry.key === key)), []);
  assert.equal(raw.pinned_from.repository, "https://github.com/PDP-Connect/data-connectors");
  assert.match(raw.pinned_from.commit, /^[0-9a-f]{40}$/);
  assert.equal(raw.source_commit, raw.pinned_from.commit);
  assert.equal(raw.pinned_from.pull_request, 822);
  assert.ok(!Number.isNaN(Date.parse(raw.pinned_from.written_at)));
});

test("no working note is published: nothing under public/ is a .md file, and the post-build step fails the export that holds one, in both modes", () => {
  // What public/ holds is what the export serves, so a note there would be at its address.
  assert.deepEqual(markdownFilesUnder(join(SITE, "public")), []);
  assert.ok(existsSync(join(SITE, "notes/shots.md")) && existsSync(join(SITE, "notes/paint.md")), "the notes live beside the site, outside public/");
  const dir = mkdtempSync(join(tmpdir(), "export-test-"));
  try {
    mkdirSync(join(dir, "shots"), { recursive: true });
    writeFileSync(join(dir, "index.html"), "<html></html>");
    assert.deepEqual(markdownFilesUnder(dir), []);
    writeFileSync(join(dir, "shots", "MAKING.md"), "a note");
    writeFileSync(join(dir, "README.MD"), "a note");
    assert.deepEqual(markdownFilesUnder(dir).sort(), ["README.MD", join("shots", "MAKING.md")]);
    assert.deepEqual(markdownFilesUnder(join(dir, "missing")), []);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
  // The step runs after every build, with or without the setting, and refuses the export.
  const script = read("scripts/mark-pinned-build.ts");
  assert.match(script, /markdownFilesUnder\(new URL\("\.\.\/out"/);
  assert.match(script, /process\.exitCode = 1/);
});
