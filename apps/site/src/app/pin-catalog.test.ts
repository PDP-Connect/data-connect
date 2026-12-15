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

test("holdProblems: an unlisted manifest not named as held, and a held name that is not unlisted, are both problems", () => {
  assert.deepEqual(holdProblems([], []), []);
  assert.deepEqual(holdProblems(["github"], ["github"]), []);
  assert.deepEqual(holdProblems(["github", "slack"], ["slack", "github"]), []);
  assert.match(holdProblems(["github", "slack"], ["slack"]).join("\n"), /not named as held: github(?!,)/);
  assert.match(holdProblems(["github"], []).join("\n"), /github/);
  assert.match(holdProblems([], ["github"]).join("\n"), /--held names that are not unlisted manifests at the commit: github/);
  assert.equal(holdProblems(["github"], ["slack"]).length, 2);
});

/** A repository with one manifest for a connector the published catalog lists and one for a connector it does not; returns its path and the commit. */
function repository(dir: string): string {
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", env: { ...process.env, GIT_DIR: undefined, GIT_INDEX_FILE: undefined, GIT_WORK_TREE: undefined } });
  git("init", "-q");
  const manifest = (key: string) => JSON.stringify({ capabilities: { public_listing: { tier: "supported" } }, connector_key: key, display_name: key });
  for (const key of [LISTED, "zz_unlisted"]) {
    mkdirSync(join(dir, "connectors", key), { recursive: true });
    writeFileSync(join(dir, "connectors", key, "manifest.json"), manifest(key));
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
