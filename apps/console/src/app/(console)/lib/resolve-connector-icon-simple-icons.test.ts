// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveConnectorIconFromSimpleIcons } from "./resolve-connector-icon-simple-icons.ts";

const GITHUB_TITLE = /<title>GitHub<\/title>/;

test("resolves an approved connector key", async () => {
  const icon = await resolveConnectorIconFromSimpleIcons("github");
  assert.ok(icon);
  assert.equal(icon.kind, "inline_svg");
  assert.match(icon.svg ?? "", /^<svg[^>]*role="img"/);
  assert.match(icon.svg ?? "", GITHUB_TITLE);
});

test("resolves an explicitly mapped hyphenated connector key", async () => {
  const icon = await resolveConnectorIconFromSimpleIcons("claude-code");
  assert.ok(icon);
  assert.match(icon.svg ?? "", /<title>Claude Code<\/title>/);
});

test("unlisted connector keys cannot borrow an existing brand icon", async () => {
  assert.ok(await resolveConnectorIconFromSimpleIcons("github"), "the approved key has an icon");
  assert.equal(await resolveConnectorIconFromSimpleIcons("git-hub"), null);
  assert.equal(await resolveConnectorIconFromSimpleIcons("GITHUB"), null);
  assert.equal(await resolveConnectorIconFromSimpleIcons("figma"), null);
});

test("returns null for a connector key with no matching slug", async () => {
  assert.equal(await resolveConnectorIconFromSimpleIcons("amazon"), null);
  assert.equal(await resolveConnectorIconFromSimpleIcons("totally-made-up-connector-xyz"), null);
});

test("returns null for an empty or blank connector key", async () => {
  assert.equal(await resolveConnectorIconFromSimpleIcons(""), null);
  assert.equal(await resolveConnectorIconFromSimpleIcons("   "), null);
});

// Next's standalone tracer copies only the traced files (outputFileTracingIncludes
// names data/simple-icons.json and icons/*.svg), never the package's own
// package.json. The lookup must not require a file the build does not ship.
test("resolves from a standalone-style layout that ships no package.json", async () => {
  const source = join(process.cwd(), "node_modules", "simple-icons");
  const root = mkdtempSync(join(tmpdir(), "standalone-layout-"));
  const previous = process.cwd();
  try {
    const pkg = join(root, "node_modules", "simple-icons");
    mkdirSync(join(pkg, "data"), { recursive: true });
    mkdirSync(join(pkg, "icons"), { recursive: true });
    cpSync(join(source, "data", "simple-icons.json"), join(pkg, "data", "simple-icons.json"));
    cpSync(join(source, "icons", "github.svg"), join(pkg, "icons", "github.svg"));
    mkdirSync(join(root, "apps", "console"), { recursive: true });
    process.chdir(join(root, "apps", "console"));
    const icon = await resolveConnectorIconFromSimpleIcons("github");
    assert.ok(icon, "a traced standalone package must still resolve");
    assert.match(icon.svg ?? "", GITHUB_TITLE);
  } finally {
    process.chdir(previous);
    rmSync(root, { force: true, recursive: true });
  }
});

// The standalone build ships only what outputFileTracingIncludes names, and the
// resolver reads that corpus by path at runtime. A pnpm install links simple-icons
// under this app's own node_modules, so a glob that points anywhere else matches
// nothing and the build silently ships no icons.
test("the standalone tracing includes name files that exist in this install", () => {
  const config = readFileSync(join(process.cwd(), "next.config.mjs"), "utf8");
  const includes = [...config.matchAll(/"([^"]*simple-icons\/[^"]+)"/g)].map((match) => match[1] ?? "");
  assert.ok(includes.length >= 2, "expected the data and icons includes");
  for (const include of includes) {
    const directory = include.replace(/\/\*\.svg$/, "");
    assert.ok(existsSync(join(process.cwd(), directory)), `${include} matches nothing from ${process.cwd()}`);
  }
});
