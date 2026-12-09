// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The pictures of the app say which commit of the app they show (public/shots/shots.json, written by the last
 * step of public/shots/MAKING.md), every picture the page shows is on disk, and that commit is in this branch's
 * history, so a picture cannot claim an app the branch does not have.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

const APP = dirname(new URL(import.meta.url).pathname);
const SHOTS = join(APP, "..", "..", "public", "shots");

interface ShotsRecord {
  app_commit: string;
  scene: string;
  taken: string;
}

/** shots.json, checked for shape: the problems, or none. */
export function shotsProblems(value: unknown): string[] {
  if (typeof value !== "object" || value === null) return ["not an object"];
  const record = value as Partial<Record<keyof ShotsRecord, unknown>>;
  const problems: string[] = [];
  if (typeof record.scene !== "string" || !record.scene) problems.push("scene: not a scene name");
  if (typeof record.app_commit !== "string" || !/^[0-9a-f]{40}$/.test(record.app_commit)) problems.push("app_commit: not a full commit hash");
  if (typeof record.taken !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(record.taken)) problems.push("taken: not a YYYY-MM-DD date");
  return problems;
}

/** The files under /shots/ that page.tsx shows: the APP_VIEWS pictures in both themes, and any literal path. */
export function shownPictures(page: string): string[] {
  const start = page.indexOf("const APP_VIEWS");
  const end = page.indexOf("] as const", start);
  if (start < 0 || end < 0) throw new Error("page.tsx has no APP_VIEWS list");
  if (!page.includes("src={`/shots/${view.key}-${theme}.webp`}") || !page.includes('(["light", "dark"] as const)')) {
    throw new Error("page.tsx no longer builds its pictures as /shots/<key>-<theme>.webp for light and dark; update this check");
  }
  const keys = [...page.slice(start, end).matchAll(/\bkey: "([\w-]+)"/g)].map((match) => match[1] ?? "");
  const literal = [...page.matchAll(/["'`]\/shots\/([\w.-]+)["'`]/g)].map((match) => match[1] ?? "");
  return [...keys.flatMap((key) => [`${key}-light.webp`, `${key}-dark.webp`]), ...literal];
}

const git = (...args: string[]): string => execFileSync("git", args, { cwd: APP, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const gitSucceeds = (...args: string[]): boolean => {
  try {
    git(...args);
    return true;
  } catch {
    return false;
  }
};

const record = JSON.parse(readFileSync(join(SHOTS, "shots.json"), "utf8")) as ShotsRecord;

test("shots.json says which scene and app commit the pictures show", () => {
  assert.deepEqual(shotsProblems(record), []);
});

test("every picture of the app the page shows is in public/shots", () => {
  const shown = shownPictures(readFileSync(join(APP, "page.tsx"), "utf8"));
  assert.ok(shown.length > 0, "the page shows no pictures of the app");
  assert.deepEqual(shown.filter((name) => !existsSync(join(SHOTS, name))), []);
});

test("the pictures' app commit is in this branch's history", (t) => {
  if (!gitSucceeds("rev-parse", "--git-dir")) {
    t.skip("NOT CHECKED: no git repository here");
    return;
  }
  const shallow = git("rev-parse", "--is-shallow-repository") === "true";
  const present = gitSucceeds("cat-file", "-e", `${record.app_commit}^{commit}`);
  const ancestor = present && gitSucceeds("merge-base", "--is-ancestor", record.app_commit, "HEAD");
  if (!ancestor && shallow) {
    // A shallow checkout (CI's default) cannot tell an old commit from a foreign one. Say so; do not pass.
    t.skip(`NOT CHECKED: shallow checkout without ${record.app_commit.slice(0, 10)}; fetch full history to check the pictures' commit`);
    return;
  }
  assert.ok(present, `shots.json app_commit ${record.app_commit} is not in this repository`);
  assert.ok(ancestor, `shots.json app_commit ${record.app_commit} is not an ancestor of HEAD: the pictures show an app this branch does not have`);
});

test("the picture checks catch what they are for", () => {
  assert.notDeepEqual(shotsProblems({ app_commit: "b100b38043", scene: "site-person", taken: "2026-12-08" }), []);
  assert.notDeepEqual(shotsProblems({ app_commit: "b100b38043a79403603b7bbaf76cdfb3c0468a76", scene: "", taken: "8 Dec" }), []);
  const page = 'const APP_VIEWS = [{ key: "today" }, { key: "gone" }] as const; (["light", "dark"] as const) src={`/shots/${view.key}-${theme}.webp`}';
  assert.deepEqual(shownPictures(page), ["today-light.webp", "today-dark.webp", "gone-light.webp", "gone-dark.webp"]);
});
