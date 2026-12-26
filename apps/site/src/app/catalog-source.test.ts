// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The preview build (SITE_PINNED_CATALOG=1) cannot reach a build made without the setting: the picker returns the published copy unless the setting is exactly "1",
// the marker and the pinned copy are written only by a build with it, and nothing else reads either catalog file.
// Source-level where it can be: no build needed. The same words and files are searched for in a real ordinary build's export by the build checks.

import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BUILT_WALL } from "./built-catalog.tsx";
import { isPinnedBuild, isPreviewMarker, PREVIEW_MARKER_PATH, pickBuiltCatalog, previewMarker } from "./catalog-source.ts";
import { readCatalog, wallState } from "./catalog.ts";
import { OpeningParagraph } from "./count-lines.tsx";
import { LIFE_AREAS, SAME_SERVICE } from "./life.ts";
import { isPublishedFile, prepareExport, previewFiles, strayFilesInPublic, unexpectedFilesUnder } from "../../scripts/mark-pinned-build.ts";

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
  // The opening paragraph of a pinned build says the count read from the pinned catalog (the services it offers), and no element of the line's class stands above the bar.
  const pinnedCounts = wallState(readCatalog(JSON.parse(read("pinned/catalog.json"))), LIFE_AREAS, SAME_SERVICE).counts;
  const paragraph = renderToStaticMarkup(createElement(OpeningParagraph, { counts: pinnedCounts }));
  const visible = paragraph.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").replace(/ ([.,])/g, "$1").trim();
  assert.match(visible, new RegExp(` ${pinnedCounts.offered} data sources work today\\.`));
  assert.doesNotMatch(paragraph, /site-preview|Preview|It works with/);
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
  assert.match(read("package.json"), /"build": "next build --webpack && node --import tsx scripts\/mark-pinned-build\.ts && node --import tsx scripts\/check-offered\.ts"/);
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

test("no working note is published: nothing under public/ is a kind of file the site does not publish, and the post-build step refuses an export that holds one, by rule and before it writes", () => {
  // What public/ holds is what the export serves, so a note there would be at its address.
  assert.deepEqual(unexpectedFilesUnder(join(SITE, "public")), []);
  assert.ok(existsSync(join(SITE, "notes/shots.md")) && existsSync(join(SITE, "notes/paint.md")), "the notes live beside the site, outside public/");
  const pinnedText = read("pinned/catalog.json");
  const dir = mkdtempSync(join(tmpdir(), "export-test-"));
  try {
    // An export as a build makes it: pages, the framework's data files, scripts, the site's own json files, and a copy of public/.
    cpSync(join(SITE, "public"), dir, { recursive: true });
    mkdirSync(join(dir, "_next", "static"), { recursive: true });
    writeFileSync(join(dir, "index.html"), "<html></html>");
    writeFileSync(join(dir, "index.txt"), "data");
    writeFileSync(join(dir, "__next._tree.txt"), "data");
    writeFileSync(join(dir, "_next", "static", "a.js"), "1");
    assert.deepEqual(unexpectedFilesUnder(dir), []);
    // A stray note in public/ (as .md, and as .txt, in a folder and at the top) is named, whatever its extension.
    writeFileSync(join(dir, "shots", "MAKING.md"), "a note");
    writeFileSync(join(dir, "README.MD"), "a note");
    writeFileSync(join(dir, "notes.txt"), "a note");
    writeFileSync(join(dir, "shots", "scratch.json"), "{}");
    writeFileSync(join(dir, "draft.docx"), "a note");
    assert.deepEqual(unexpectedFilesUnder(dir).sort(), ["README.MD", "draft.docx", "notes.txt", "shots/MAKING.md", "shots/scratch.json"]);
    assert.deepEqual(unexpectedFilesUnder(join(dir, "missing")), []);
    // The step checks first: with the notes there it names them, exits with a problem and writes neither the pinned catalog nor the marker.
    const before = existsSync(join(dir, "catalog.json")) ? readFileSync(join(dir, "catalog.json"), "utf8") : null;
    const refused = prepareExport(dir, "1", pinnedText);
    assert.deepEqual(refused.written, []);
    assert.equal(refused.problems.length, 1);
    for (const name of ["out/shots/MAKING.md", "out/README.MD", "out/notes.txt", "out/draft.docx", "out/shots/scratch.json"]) assert.ok(refused.problems[0]?.includes(name), name);
    assert.equal(existsSync(join(dir, "preview-build.json")), false);
    assert.equal(existsSync(join(dir, "catalog.json")) ? readFileSync(join(dir, "catalog.json"), "utf8") : null, before);
    // The same in an ordinary build (no setting): still refused.
    assert.equal(prepareExport(dir, undefined, pinnedText).problems.length, 1);
    // Without the notes it goes on and writes the preview files (pinned build) or nothing (ordinary).
    for (const name of ["shots/MAKING.md", "README.MD", "notes.txt", "draft.docx", "shots/scratch.json"]) rmSync(join(dir, name));
    assert.deepEqual(prepareExport(dir, undefined, pinnedText), { problems: [], written: [] });
    assert.deepEqual(prepareExport(dir, "1", pinnedText), { problems: [], written: ["/catalog.json", "/preview-build.json"] });
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
  // The rule by path: a .txt is the framework's only when it is named __next.* or is the data of a page beside it; a .json only when it is the site's own.
  const beside = new Set(["index.html", "index.txt", "notes.txt"]);
  assert.equal(isPublishedFile("index.txt", beside), true);
  assert.equal(isPublishedFile("notes.txt", beside), false);
  assert.equal(isPublishedFile("approval-example/__next._full.txt", beside), true);
  assert.equal(isPublishedFile("catalog.json", beside), true);
  assert.equal(isPublishedFile("elsewhere/catalog.json", beside), false);
  assert.equal(isPublishedFile("_next/static/chunks/a.js.map", beside), false);
  // The step runs after every build, with or without the setting, and refuses the export.
  const script = read("scripts/mark-pinned-build.ts");
  assert.match(script, /prepareExport\(root, process\.env\.SITE_PINNED_CATALOG/);
  assert.match(script, /process\.exitCode = 1/);
});

test("a note in public/ named like the framework's text files is still a stray: public/ is checked by origin, not by name", () => {
  // The real public/ holds none, and no .txt or .md at all.
  assert.deepEqual(strayFilesInPublic(join(SITE, "public")), []);
  const pinnedText = read("pinned/catalog.json");
  const dir = mkdtempSync(join(tmpdir(), "export-test-"));
  const publicDir = mkdtempSync(join(tmpdir(), "public-test-"));
  try {
    // A build's export, with the framework's own payloads: an index.txt beside index.html is fine in out/ when the build wrote it.
    writeFileSync(join(dir, "index.html"), "<html></html>");
    writeFileSync(join(dir, "index.txt"), "data");
    writeFileSync(join(dir, "__next._tree.txt"), "data");
    mkdirSync(join(publicDir, "shots"), { recursive: true });
    writeFileSync(join(publicDir, "catalog.json"), "{}");
    assert.deepEqual(prepareExport(dir, undefined, pinnedText, publicDir), { problems: [], written: [] });
    // A note in public/ named index.txt (copied to out/ beside index.html it would pass the export check) is refused, named.
    for (const name of ["index.txt", "__next.notes.txt", "shots/NOTES.md", "approval-example/index.txt"]) {
      mkdirSync(join(publicDir, name, ".."), { recursive: true });
      writeFileSync(join(publicDir, name), "a note");
      const copy = join(dir, name.split("/").pop() ?? name);
      const existed = existsSync(copy);
      if (!existed) writeFileSync(copy, "copy");
      const refused = prepareExport(dir, "1", pinnedText, publicDir);
      assert.deepEqual(refused.written, [], name);
      assert.equal(refused.problems.length, 1, name);
      assert.ok(refused.problems[0]?.includes(`public/${name}`), `${name}: ${refused.problems[0]}`);
      assert.equal(existsSync(join(dir, "preview-build.json")), false, name);
      rmSync(join(publicDir, name));
      if (!existed) rmSync(copy);
    }
    assert.deepEqual(strayFilesInPublic(publicDir), []);
    // Without public/ given, the export check alone is as before.
    assert.deepEqual(prepareExport(dir, undefined, pinnedText).problems, []);
  } finally {
    rmSync(dir, { force: true, recursive: true });
    rmSync(publicDir, { force: true, recursive: true });
  }
  assert.match(read("scripts/mark-pinned-build.ts"), /new URL\("\.\.\/public", import\.meta\.url\)\.pathname\);/);
});

test("public/ has its own list of what may be there: public/preview-build.json is refused, though the export may hold the marker a pinned build writes", () => {
  const pinnedText = read("pinned/catalog.json");
  const dir = mkdtempSync(join(tmpdir(), "export-test-"));
  const publicDir = mkdtempSync(join(tmpdir(), "public-test-"));
  try {
    writeFileSync(join(dir, "index.html"), "<html></html>");
    for (const name of ["catalog.json", "shots/shots.json", "shots/drift-baseline.json"]) {
      mkdirSync(join(publicDir, name, ".."), { recursive: true });
      writeFileSync(join(publicDir, name), "{}");
    }
    assert.deepEqual(strayFilesInPublic(publicDir), [], "the three data files public/ keeps are allowed");
    // The export may hold the marker (the build writes it there), so the export check alone passes it; the check on public/ must not.
    writeFileSync(join(publicDir, "preview-build.json"), "{}");
    writeFileSync(join(dir, "preview-build.json"), "{}");
    assert.deepEqual(unexpectedFilesUnder(dir), []);
    assert.deepEqual(strayFilesInPublic(publicDir), ["preview-build.json"]);
    const refused = prepareExport(dir, undefined, pinnedText, publicDir);
    assert.deepEqual(refused.written, []);
    assert.equal(refused.problems.length, 1);
    assert.ok(refused.problems[0]?.includes("public/preview-build.json"), refused.problems[0]);
    // Other json files in public/ stay refused; the real public/ is clean.
    rmSync(join(publicDir, "preview-build.json"));
    writeFileSync(join(publicDir, "other.json"), "{}");
    assert.deepEqual(strayFilesInPublic(publicDir), ["other.json"]);
  } finally {
    rmSync(dir, { force: true, recursive: true });
    rmSync(publicDir, { force: true, recursive: true });
  }
  assert.deepEqual(strayFilesInPublic(join(SITE, "public")), []);
  // The export's list is the public/ list and the marker, so the marker is the one file the export may hold that public/ may not.
  assert.equal(isPublishedFile("preview-build.json", new Set()), true);
});
