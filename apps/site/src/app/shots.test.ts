// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The pictures of the app say which commit of the app they show (public/shots/shots.json, written by the last
 * step of apps/site/notes/shots.md), every picture the page shows is on disk, and that commit is in this branch's
 * history, so a picture cannot claim an app the branch does not have. In CI a checkout that cannot answer the
 * history question fails; on a developer's machine it says NOT CHECKED.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { stageServices } from "./built-catalog.tsx";
import { readCatalog, wallState } from "./catalog.ts";
import { LIFE_AREAS, SAME_SERVICE } from "./life.ts";

const APP = dirname(new URL(import.meta.url).pathname);
const SHOTS = join(APP, "..", "..", "public", "shots");

interface ShotsRecord {
  app_commit: string;
  scene: string;
  /** The phone pictures (`<page>-phone-<theme>.webp`): taken in the same scene and app commit, at this window size and scale, on this day. */
  phone: { height: number; scale: number; taken: string; width: number };
  /** public/share.png, the picture a pasted link shows: the ids of the marks the opening it was taken from draws (the thirty), and the day. */
  share: { offered: string[]; taken: string };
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
  const phone = record.phone as Partial<Record<keyof ShotsRecord["phone"], unknown>> | undefined;
  if (typeof phone !== "object" || phone === null) problems.push("phone: not an object");
  else {
    if (typeof phone.taken !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(phone.taken)) problems.push("phone.taken: not a YYYY-MM-DD date");
    for (const field of ["width", "height", "scale"] as const) if (typeof phone[field] !== "number" || !(phone[field] > 0)) problems.push(`phone.${field}: not a positive number`);
  }
  return problems;
}

/** The files under /shots/ that page.tsx shows: every APP_VIEWS picture, for light and dark and for the laptop and the phone, and any literal path. */
export function shownPictures(page: string): string[] {
  const start = page.indexOf("const APP_VIEWS");
  const end = page.indexOf("] as const", start);
  if (start < 0 || end < 0) throw new Error("page.tsx has no APP_VIEWS list");
  if (
    !page.includes('src={`/shots/${view.key}${device === "phone" ? "-phone" : ""}-${theme}.webp`}') ||
    !page.includes('(["light", "dark"] as const)') ||
    !page.includes('(["laptop", "phone"] as const)')
  ) {
    throw new Error("page.tsx no longer builds its pictures as /shots/<key>[-phone]-<theme>.webp for light and dark and for laptop and phone; update this check");
  }
  const keys = [...page.slice(start, end).matchAll(/\bkey: "([\w-]+)"/g)].map((match) => match[1] ?? "");
  const literal = [...page.matchAll(/["'`]\/shots\/([\w.-]+)["'`]/g)].map((match) => match[1] ?? "");
  return [...keys.flatMap((key) => ["light", "dark"].flatMap((theme) => [`${key}-${theme}.webp`, `${key}-phone-${theme}.webp`])), ...literal];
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

/** What git said about the pictures' commit in this checkout. */
interface Ancestry {
  /** There is a git repository here and git runs. */
  readonly repository: boolean;
  /** The checkout holds only the newest part of the history. */
  readonly shallow: boolean;
  /** The commit object is in the repository. */
  readonly present: boolean;
  /** `git merge-base --is-ancestor <commit> HEAD` succeeded. Finding the object is not enough. */
  readonly ancestor: boolean;
}

type AncestryVerdict = { readonly outcome: "pass" } | { readonly outcome: "fail" | "not-checked"; readonly reason: string };

/**
 * Pass only when the commit is an ancestor of HEAD. A checkout that cannot answer (no repository, or a shallow
 * one that does not reach the commit) fails in CI and is reported as not checked elsewhere.
 */
export function ancestryVerdict(commit: string, seen: Ancestry, ci: boolean): AncestryVerdict {
  if (seen.repository && seen.present && seen.ancestor) return { outcome: "pass" };
  const cannotTell = seen.repository
    ? seen.shallow && `this checkout is shallow and does not reach back to ${commit}`
    : `there is no git history here to look for ${commit} in`;
  if (cannotTell) {
    return ci
      ? { outcome: "fail", reason: `cannot verify shots.json app_commit ${commit}: ${cannotTell}. Deepen the checkout (fetch-depth in the workflow) until it reaches that commit, or retake the pictures (apps/site/notes/shots.md).` }
      : { outcome: "not-checked", reason: `NOT CHECKED: ${cannotTell}; fetch full history to check the pictures' commit` };
  }
  return seen.present
    ? { outcome: "fail", reason: `shots.json app_commit ${commit} is not an ancestor of HEAD: the pictures show an app this branch does not have` }
    : { outcome: "fail", reason: `shots.json app_commit ${commit} is not in this repository` };
}

const record = JSON.parse(readFileSync(join(SHOTS, "shots.json"), "utf8")) as ShotsRecord;

test("shots.json says which scene and app commit the pictures show", () => {
  assert.deepEqual(shotsProblems(record), []);
});

test("every picture of the app the page shows is in public/shots, the phone pictures too", () => {
  const shown = shownPictures(readFileSync(join(APP, "(site)", "page.tsx"), "utf8"));
  assert.ok(shown.length > 0, "the page shows no pictures of the app");
  assert.equal(shown.filter((name) => name.includes("-phone-")).length, shown.length / 2, "half the pictures the page shows are the phone's");
  assert.deepEqual(shown.filter((name) => !existsSync(join(SHOTS, name))), []);
});

test("the pictures' app commit is in this branch's history", (t) => {
  const repository = gitSucceeds("rev-parse", "--git-dir");
  const present = repository && gitSucceeds("cat-file", "-e", `${record.app_commit}^{commit}`);
  const seen: Ancestry = {
    repository,
    shallow: repository && git("rev-parse", "--is-shallow-repository") === "true",
    present,
    ancestor: present && gitSucceeds("merge-base", "--is-ancestor", record.app_commit, "HEAD"),
  };
  const verdict = ancestryVerdict(record.app_commit, seen, process.env.CI === "true");
  if (verdict.outcome === "not-checked") {
    t.skip(verdict.reason);
    return;
  }
  assert.equal(verdict.outcome, "pass", verdict.outcome === "fail" ? verdict.reason : undefined);
});

/** The marks the opening draws for one copy of the catalog (the services it shows on its stage), by the one definition the page uses (wallState tiers, then stageServices, as built-catalog.tsx reads them). */
const marksIn = (file: "public" | "pinned"): string[] => {
  const catalog = readCatalog(JSON.parse(readFileSync(join(APP, "..", "..", file, "catalog.json"), "utf8")));
  return stageServices(LIFE_AREAS, wallState(catalog, LIFE_AREAS, SAME_SERVICE).tiers).map((source) => source.id).sort();
};

/** The share picture's recorded set against the two copies a build can use. Pure, so the failure message can be tested. */
export function shareProblem(recorded: readonly string[], published: readonly string[], pinned: readonly string[]): string | undefined {
  const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().join() === [...b].sort().join();
  if (same(recorded, published) || same(recorded, pinned)) return undefined;
  return `public/share.png shows the marks of [${[...recorded].sort().join(", ")}], which is neither the opening's marks for the published catalog [${[...published].join(", ")}] nor for the pinned catalog [${[...pinned].join(", ")}]: retake the picture (apps/site/notes/shots.md) and record it in shots.json`;
}

// The picture is one file for both builds, so it may match either copy of the catalog, not only the one this run was built with. The picture goes public
// with the next release, whose catalog is the pinned one; the published copy still matches until the catalog the site publishes moves on.
test("the picture a pasted link shows is of the opening's marks for the published or the pinned catalog", () => {
  assert.ok(existsSync(join(SHOTS, "..", "share.png")), "public/share.png is missing");
  assert.match(record.share.taken, /^\d{4}-\d{2}-\d{2}$/, "shots.json share.taken: not a YYYY-MM-DD date");
  assert.equal(shareProblem(record.share.offered, marksIn("public"), marksIn("pinned")), undefined);
});

test("the share picture check fails for a set that is neither copy's", () => {
  const published = ["amazon", "chase", "whatsapp"];
  const pinned = ["amazon", "gmail"];
  assert.equal(shareProblem(["whatsapp", "chase", "amazon"], published, pinned), undefined);
  assert.equal(shareProblem(["gmail", "amazon"], published, pinned), undefined);
  assert.match(shareProblem(["amazon", "gmail", "whatsapp"], published, pinned) ?? "", /retake the picture \(apps\/site\/notes\/shots\.md\)/);
  assert.notEqual(shareProblem([], published, pinned), undefined);
});

test("the picture checks catch what they are for", () => {
  assert.notDeepEqual(shotsProblems({ app_commit: "b100b38043", scene: "site-person", taken: "2026-12-08" }), []);
  assert.deepEqual(shotsProblems({ app_commit: "b100b38043a79403603b7bbaf76cdfb3c0468a76", phone: { height: 844, scale: 2, taken: "2026-12-14", width: 390 }, scene: "site-person", taken: "2026-12-08" }), []);
  assert.notDeepEqual(shotsProblems({ app_commit: "b100b38043a79403603b7bbaf76cdfb3c0468a76", scene: "site-person", taken: "2026-12-08" }), [], "phone record missing");
  assert.notDeepEqual(shotsProblems({ app_commit: "b100b38043a79403603b7bbaf76cdfb3c0468a76", scene: "", taken: "8 Dec" }), []);
  const page = 'const APP_VIEWS = [{ key: "today" }, { key: "gone" }] as const; (["light", "dark"] as const) (["laptop", "phone"] as const) src={`/shots/${view.key}${device === "phone" ? "-phone" : ""}-${theme}.webp`}';
  assert.deepEqual(shownPictures(page), ["today-light.webp", "today-phone-light.webp", "today-dark.webp", "today-phone-dark.webp", "gone-light.webp", "gone-phone-light.webp", "gone-dark.webp", "gone-phone-dark.webp"]);
  // A page that stopped showing the phone pictures no longer matches what this check reads.
  assert.throws(() => shownPictures('const APP_VIEWS = [{ key: "today" }] as const; (["light", "dark"] as const) src={`/shots/${view.key}-${theme}.webp`}'));
});

test("a checkout that cannot verify the pictures' commit fails in CI and is not checked elsewhere", () => {
  const commit = "b100b38043a79403603b7bbaf76cdfb3c0468a76";
  const full: Ancestry = { repository: true, shallow: false, present: true, ancestor: true };
  for (const ci of [true, false]) {
    assert.deepEqual(ancestryVerdict(commit, full, ci), { outcome: "pass" });
    assert.deepEqual(ancestryVerdict(commit, { ...full, shallow: true }, ci), { outcome: "pass" }, "a shallow checkout that reaches the commit passes");
    // The object alone is not enough, in a full checkout or a shallow one.
    assert.notEqual(ancestryVerdict(commit, { ...full, ancestor: false }, ci).outcome, "pass");
    assert.notEqual(ancestryVerdict(commit, { ...full, shallow: true, ancestor: false }, ci).outcome, "pass");
    assert.equal(ancestryVerdict(commit, { ...full, present: false, ancestor: false }, ci).outcome, "fail", "a full checkout without the commit fails everywhere");
  }
  const cannotTell: Ancestry[] = [
    { repository: true, shallow: true, present: false, ancestor: false },
    { repository: true, shallow: true, present: true, ancestor: false },
    { repository: false, shallow: false, present: false, ancestor: false },
  ];
  for (const seen of cannotTell) {
    const inCi = ancestryVerdict(commit, seen, true);
    assert.equal(inCi.outcome, "fail");
    assert.match(inCi.outcome === "fail" ? inCi.reason : "", new RegExp(`${commit}.*Deepen the checkout.*retake the pictures`));
    assert.equal(ancestryVerdict(commit, seen, false).outcome, "not-checked");
  }
});
