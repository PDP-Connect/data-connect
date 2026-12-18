// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The pin (scripts/pin-catalog.ts) never drops a manifest silently. A manifest at the commit that the published catalog does not list stops the run
// unless it is named as held, and a held name that is not unlisted stops it too. The run is exercised whole, against a small repository made here.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readCatalog } from "./catalog.ts";
import { holdProblems } from "../../scripts/pin-catalog.ts";

const SITE = join(new URL(import.meta.url).pathname, "../../..");
const published = readCatalog(JSON.parse(readFileSync(join(SITE, "public/catalog.json"), "utf8")));
const LISTED = published.connectors[0]?.key ?? "";

test("holdProblems compares keys as the catalog writes them: a hyphen and an underscore are the same key", () => {
  assert.deepEqual(holdProblems(["zz_two_words"], ["zz-two-words"]), []);
  assert.deepEqual(holdProblems(["zz-two-words"], ["zz_two_words"]), []);
  assert.equal(holdProblems(["zz-two-words"], []).length, 1);
  assert.match(holdProblems([], ["zz-two-words"]).join("\n"), /zz-two-words/);
});

test("holdProblems: an unlisted manifest not named as held, and a held name that is not unlisted, are both problems", () => {
  assert.deepEqual(holdProblems([], []), []);
  assert.deepEqual(holdProblems(["github"], ["github"]), []);
  assert.deepEqual(holdProblems(["github", "slack"], ["slack", "github"]), []);
  assert.match(holdProblems(["github", "slack"], ["slack"]).join("\n"), /not named as held: github(?!,)/);
  assert.match(holdProblems(["github"], []).join("\n"), /github/);
  assert.match(holdProblems([], ["github"]).join("\n"), /--held names that are not unlisted manifests at the commit: github/);
  assert.equal(holdProblems(["github"], ["slack"]).length, 2);
});

/** A repository with one manifest for a connector the published catalog lists and one for a connector it does not; returns its path and the commit.
 *  The folders are written as given (`folders`), so a test can write a key with hyphens, as a connector's folder may be. */
function repository(dir: string, folders: readonly [folder: string, key: string][] = [[LISTED, LISTED], ["zz_unlisted", "zz_unlisted"]]): string {
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", env: { ...process.env, GIT_DIR: undefined, GIT_INDEX_FILE: undefined, GIT_WORK_TREE: undefined } });
  git("init", "-q");
  const manifest = (key: string) => JSON.stringify({ capabilities: { public_listing: { tier: "supported" } }, connector_key: key, display_name: key });
  for (const [folder, key] of folders) {
    mkdirSync(join(dir, "connectors", folder), { recursive: true });
    writeFileSync(join(dir, "connectors", folder, "manifest.json"), manifest(key));
  }
  git("add", "connectors");
  git("commit", "-q", "-m", "manifests");
  return git("rev-parse", "HEAD").trim();
}

function pin(repo: string, commit: string, out: string, ...held: string[]) {
  const result = spawnSync(process.execPath, ["--import", "tsx", join(SITE, "scripts/pin-catalog.ts"), "--repo", repo, "--commit", commit, "--out", out, ...held.flatMap((name) => ["--held", name])], { cwd: SITE, encoding: "utf8" });
  return { output: `${result.stdout}${result.stderr}`, status: result.status };
}

test("the pin run stops and names an unlisted manifest, passes when it is named as held, and stops on a stale hold", () => {
  const dir = mkdtempSync(join(tmpdir(), "pin-test-"));
  try {
    const commit = repository(dir);
    const out = join(dir, "pinned.json");

    const unnamed = pin(dir, commit, out);
    assert.notEqual(unnamed.status, 0);
    assert.match(unnamed.output, /zz_unlisted/);
    assert.equal(existsSync(out), false, "nothing is written when the run stops");

    const held = pin(dir, commit, out, "zz_unlisted");
    assert.equal(held.status, 0, held.output);
    assert.match(held.output, /^held: zz_unlisted$/m);
    const pinned = JSON.parse(readFileSync(out, "utf8")) as { connectors: { key: string }[] };
    assert.deepEqual(pinned.connectors.map((connector) => connector.key), [LISTED]);
    rmSync(out);

    const stale = pin(dir, commit, out, "zz_unlisted", "never_a_manifest");
    assert.notEqual(stale.status, 0);
    assert.match(stale.output, /never_a_manifest/);
    assert.equal(existsSync(out), false);
    // A name that is listed (so not unlisted) is a stale hold too.
    const listed = pin(dir, commit, out, "zz_unlisted", LISTED);
    assert.notEqual(listed.status, 0);
    assert.ok(listed.output.includes(LISTED));
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("a connector whose folder is written with hyphens is read, not dropped, and a hyphenated folder can be held by either spelling", () => {
  // A published connector whose key has an underscore, with its folder written with hyphens at the commit.
  const underscored = published.connectors.map((entry) => entry.key).find((key) => key.includes("_"));
  assert.ok(underscored, "the published catalog has a key with an underscore");
  const hyphenated = underscored.replace(/_/g, "-");
  const dir = mkdtempSync(join(tmpdir(), "pin-test-"));
  try {
    const commit = repository(dir, [[hyphenated, underscored], ["zz-hyphen-thing", "zz_hyphen_thing"]]);
    const out = join(dir, "pinned.json");
    // The hyphenated folder of a published connector is that connector, not an unlisted manifest: it is neither dropped from the pin nor reported as unlisted.
    const unnamed = pin(dir, commit, out);
    assert.notEqual(unnamed.status, 0);
    assert.match(unnamed.output, /not named as held: zz_hyphen_thing/);
    assert.doesNotMatch(unnamed.output.split("\n").filter((line) => /not named as held/.test(line)).join("\n"), new RegExp(`${hyphenated}|${underscored}`));
    for (const spelling of ["zz-hyphen-thing", "zz_hyphen_thing"]) {
      const held = pin(dir, commit, out, spelling);
      assert.equal(held.status, 0, held.output);
      const pinned = JSON.parse(readFileSync(out, "utf8")) as { connectors: { key: string }[] };
      assert.ok(pinned.connectors.some((connector) => connector.key === underscored), `${underscored} stays in the pin (held as ${spelling})`);
      assert.equal(pinned.connectors.some((connector) => connector.key.startsWith("zz")), false, "the held one is absent from the pin");
      rmSync(out);
    }
    // The published connector itself named as held, in either spelling, is a stale hold.
    assert.notEqual(pin(dir, commit, out, "zz-hyphen-thing", hyphenated).status, 0);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("two folders for one key (foo-bar and foo_bar) stop the run, naming both, and write nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "pin-test-"));
  try {
    const commit = repository(dir, [[LISTED, LISTED], ["zz-twin-thing", "zz_twin_thing"], ["zz_twin_thing", "zz_twin_thing"]]);
    const out = join(dir, "pinned.json");
    // Held does not matter: the clash is its own stop.
    for (const held of [[], ["zz_twin_thing"]]) {
      const run = pin(dir, commit, out, ...held);
      assert.notEqual(run.status, 0, run.output);
      assert.ok(run.output.includes("connectors/zz-twin-thing") && run.output.includes("connectors/zz_twin_thing"), run.output);
      assert.equal(existsSync(out), false, "nothing is written when the run stops");
    }
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("only 'no manifest at that commit' means no manifest: any other git error stops the run and shows what git said", () => {
  const dir = mkdtempSync(join(tmpdir(), "pin-test-"));
  try {
    // A folder with no manifest is skipped (it has none at the commit); the run goes on.
    const commit = repository(dir, [[LISTED, LISTED]]);
    mkdirSync(join(dir, "connectors", "zz_no_manifest"), { recursive: true });
    writeFileSync(join(dir, "connectors", "zz_no_manifest", "README.txt"), "no manifest here");
    execFileSync("git", ["-C", dir, "add", "connectors"]);
    execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "note"]);
    const withNote = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const out = join(dir, "pinned.json");
    const fine = pin(dir, withNote, out);
    assert.equal(fine.status, 0, fine.output);
    rmSync(out);
    // Damage the repository: the object of a folder's tree goes missing, so git cannot answer for that folder. The old run took that for "no manifest".
    const tree = execFileSync("git", ["-C", dir, "rev-parse", `${withNote}:connectors/${LISTED}`], { encoding: "utf8" }).trim();
    rmSync(join(dir, ".git", "objects", tree.slice(0, 2), tree.slice(2)));
    const broken = pin(dir, withNote, out);
    assert.notEqual(broken.status, 0, broken.output);
    assert.match(broken.output, /git ls-tree [^\n]* failed: [\s\S]*(fatal|error|not a valid|unable)/i);
    assert.equal(existsSync(out), false, "nothing is written when the run stops");
    assert.equal(commit.length, 40);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
