// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// No page and no README states by hand how many services there are or how large a download is: both change with a connector or a release,
// and nobody then looks for the sentence. The page writes them from the published catalog and the newest release.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

const APP = new URL("./", import.meta.url);
const ROOT = new URL("../../../../", import.meta.url);
// "Two different services" is a way of speaking; from five on, a number says how many there are.
const NUMBER = "(?:\\d+|five|six|seven|eight|nine|ten|eleven|twelve|(?:twen|thir|for|fif|six|seven|eigh|nine)ty|dozens of|a hundred)";
/** "55 services", "ten data sources", "more than 20 different connectors", "580 MB". */
const TYPED = new RegExp(`\\b${NUMBER}\\+? (?:[a-z]+ )?(?:services|data sources|sources|connectors|integrations)\\b|\\b\\d+(?:\\.\\d+)? ?[MG]B\\b`, "iu");

const withoutComments = (code: string): string => code.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/(^|\s)\/\/.*$/gmu, "$1");
const typedIn = (text: string): string[] => text.split("\n").filter((line) => TYPED.test(line)).map((line) => line.trim());

test("the check finds a typed number of services and a typed size", () => {
  for (const wrong of ["Connect 55 services today.", "Ten data sources work today.", "More than 20 different connectors.", "About 580 MB for a Mac.", "430 to 460 MB"]) {
    assert.equal(typedIn(wrong).length, 1, wrong);
  }
  for (const fine of ["`${offered} data sources work today.`", "Needs macOS 13.5 or later.", "Add a data source.", "The page says how large each file is."]) {
    assert.deepEqual(typedIn(fine), [], fine);
  }
});

test("no sentence of the site states its own number of services or size of a download", () => {
  const files = readdirSync(APP, { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/u.test(file) && !/\.test\.tsx?$/u.test(file));
  assert.ok(files.includes("sentences.ts") && files.some((file) => file.endsWith("page.tsx")));
  for (const file of files) assert.deepEqual(typedIn(withoutComments(readFileSync(new URL(file.split("/").map(encodeURIComponent).join("/"), APP), "utf8"))), [], file);
});

test("the README states no number of services and no size of a download", () => {
  assert.deepEqual(typedIn(readFileSync(new URL("README.md", ROOT), "utf8")), []);
});

test("a desktop release starts the website's build once it is Latest, and no timer does", () => {
  const release = readFileSync(new URL(".github/workflows/desktop-release.yml", ROOT), "utf8");
  const finalize = readFileSync(new URL("scripts/publish-signed-macos.mjs", ROOT), "utf8");
  const site = readFileSync(new URL(".github/workflows/site-follow.yml", ROOT), "utf8");
  assert.doesNotMatch(release, /site-follow\.yml/u, "a version that waits for its signed Mac files is not on the site yet");
  assert.match(finalize, /"workflow",\s*"run",\s*"site-follow\.yml",[^)]*"--ref",\s*"main",\s*"-f",\s*"dry_run=false"/u);
  assert.doesNotMatch(site, /^\s*(?:schedule|- cron):/mu);
  assert.match(site, /^ {2}workflow_dispatch:/mu);
});
