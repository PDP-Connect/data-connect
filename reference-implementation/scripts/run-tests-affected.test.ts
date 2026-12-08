// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import {
  collectChangeSet,
  collectPrChangeSet,
  formatDepthSummary,
  parseDepth,
  prFeedbackPlan,
  selectAffectedTests,
  validateFilesFrom,
} from "./run-tests-affected.ts";
import { forcesFullRi, isRiImpactPath } from "./run-tests-impact-paths.ts";

const scratchRoot = join(homedir(), ".tmp", "testeng", "dcri");
const roots: string[] = [];
const staticImport = (specifier: string) =>
  ["import ", JSON.stringify(specifier), ";"].join("");
const dynamicImport = (specifier: string) =>
  ["const load = () => import(", JSON.stringify(specifier), ");"].join("");
const inventorySource = `const ${["test", "Dir"].join("")} = __dirname; await ${["re", "addir"].join("")}(${["test", "Dir"].join("")}, { withFileTypes: true });`;

async function tree(files: Record<string, string>): Promise<string> {
  await mkdir(scratchRoot, { recursive: true });
  const root = await mkdtemp(join(scratchRoot, "fast-test-"));
  roots.push(root);
  for (const [path, source] of Object.entries(files)) {
    const destination = join(root, path);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, source);
  }
  return root;
}

/** Commit `files` in a fresh git repo; returns [gitRoot, referenceImplementationDir]. */
async function gitTree(
  files: Record<string, string>,
): Promise<[string, string]> {
  const root = await tree(files);
  git(root, "init", "-q");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "base", "--no-gpg-sign");
  return [root, join(root, "reference-implementation")];
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    },
  });
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

test("CI classification and selection share exact outside impact paths", async () => {
  for (const path of [
    "package.json", "package-lock.json", ".github/anything.yml", "packages/other/index.ts",
    "another/app/package.json", "docs/nested/Cargo.lock", "apps/console/pnpm-lock.yaml",
    // The pre-selector workflow classifier ran the suite for each of these.
    "scripts/test-sandbox/run.sh", "scripts/test-scratch/lib.mjs", "scripts/ci-test-resource-sampler.mjs",
    "scripts/ci-test-resource-sampler.test.mjs", "public/desktop-ui-tokens.generated.css",
  ]) {
    assert.ok(forcesFullRi(path) && isRiImpactPath(path), path);
  }
  for (const path of ["docs/a.md", "apps/other/index.ts", "scripts/test-sandbox-old/file", "public/other.css"]) {
    assert.equal(isRiImpactPath(path), false, path);
  }
  assert.equal(isRiImpactPath("apps/console/src/route.ts"), false);
  assert.equal(isRiImpactPath("apps/console/src/styles/ink-carbon.css"), true);
  assert.equal(isRiImpactPath("apps/console/src/styles/grammar-tokens.css"), true);
  assert.equal(forcesFullRi("apps/console/src/route.ts"), false);
  assert.equal(isRiImpactPath("reference-implementation/server/index.ts"), true);
  const [root, ri] = await gitTree({
    "reference-implementation/test/changed.test.ts": "export const v=1",
    "reference-implementation/test/other.test.ts": "",
    "apps/other/readme.md": "old",
    ".github/protected/a": "retire",
  });
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  await writeFile(join(ri, "test/changed.test.ts"), "export const v=2");
  await writeFile(join(root, "apps/other/readme.md"), "new");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "mixed", "--no-gpg-sign");
  const files = ["test/changed.test.ts", "test/other.test.ts"];
  const mixed = collectPrChangeSet(ri, base);
  assert.deepEqual(mixed.addedOrModified, ["reference-implementation/test/changed.test.ts"]);
  const selected = await selectAffectedTests(ri, files, mixed, { depth: "all" });
  assert.deepEqual(prFeedbackPlan(selected, files.length), { mode: "affected", files: [files[0]], consoleFiles: [], total: 2 });
  git(root, "mv", ".github/protected/a", "apps/other/moved");
  git(root, "commit", "-q", "-m", "move out of policy", "--no-gpg-sign");
  const protectedMove = collectPrChangeSet(ri, base);
  assert.deepEqual(protectedMove.deleted, [".github/protected/a"]);
  const fallback = await selectAffectedTests(ri, files, protectedMove, { depth: "all", prFeedback: true });
  assert.equal(prFeedbackPlan(fallback, files.length).mode, "full");
  assert.equal(prFeedbackPlan(undefined, files.length).mode, "full");
  assert.equal(prFeedbackPlan({ ...selected, files: [] }, files.length).mode, "full");
});

test("mixed Console change adds build references and transitive hosted-UI importers", async () => {
  const root = await tree({
    "server/hosted-ui.ts": "export const ui = 1;",
    "server/hosted-forward.ts": 'export { ui } from "./hosted-ui.ts";',
    "test/hosted.test.ts": 'import { ui } from "../server/hosted-forward.ts";',
    "test/build.test.ts": "const dir = process.env.PDPP_TEST_NEXT_DIST_DIR;",
    "test/composed-origin.test.ts": "",
    "test/dashboard-proxy-redirect.test.ts": "",
    "test/source.test.ts": "",
    "test/unrelated.test.ts": "",
  });
  const files = ["test/hosted.test.ts", "test/build.test.ts", "test/composed-origin.test.ts",
    "test/dashboard-proxy-redirect.test.ts", "test/source.test.ts", "test/unrelated.test.ts"];
  const addedOrModified = ["apps/console/src/proxy.ts", "reference-implementation/test/source.test.ts"];
  const selection = await selectAffectedTests(root, files, { addedOrModified, deleted: [] }, { depth: "all", prFeedback: true });
  assert.equal(selection.fallback, false);
  assert.deepEqual(selection.files, files.slice(0, 5).sort());
  assert.deepEqual(selection.consoleFiles, files.slice(0, 4).sort());
  for (const changed of [".github/actions/sandbox/action.yml", "packages/api/index.ts", "tools/app/package.json", "apps/console/bun.lock"]) {
    const broadened = await selectAffectedTests(root, files, { addedOrModified: [...addedOrModified, changed], deleted: [] },
      { depth: "all", prFeedback: true });
    assert.equal(broadened.fallback, true, changed);
  }
});

test("vendor subpaths, barrel reexports, and transitive TSX/package edges select only importers", async () => {
  const root = await tree({
    "test/consumer.test.ts": 'import { view } from "@pdpp/operator-ui/components/view";',
    "test/other.test.ts": 'import "react";',
    "vendor/operator-ui/package.json": JSON.stringify({
      name: "@pdpp/operator-ui", exports: { "./components/view": "./src/view.tsx" },
    }),
    "vendor/operator-ui/src/view.tsx": 'export { view } from "@pdpp/display";',
    "vendor/display/package.json": JSON.stringify({ name: "@pdpp/display", exports: { ".": "./src/index.ts" } }),
    "vendor/display/src/index.ts": 'export { view } from "./internal.ts";',
    "vendor/display/src/internal.ts": "export const view=1;",
  });
  const files = ["test/consumer.test.ts", "test/other.test.ts"];
  for (const path of ["vendor/display/src/internal.ts", "vendor/operator-ui/src/view.tsx"]) {
    const outcome = await selectAffectedTests(root, files, {
      addedOrModified: ["reference-implementation/" + path], deleted: [],
    }, { depth: "all" });
    assert.equal(outcome.fallback, false, outcome.reason);
    assert.deepEqual(outcome.files, [files[0]]);
  }
  const editedManifest = await selectAffectedTests(root, files, {
    addedOrModified: ["reference-implementation/vendor/display/package.json"], deleted: [],
  }, { depth: "all" });
  assert.equal(editedManifest.fallback, true);
});

test("vendor main supports only an exact root source; conditional exports and local aliases stay full", async () => {
  const root = await tree({
    "test/consumer.test.ts": 'const value = require("@pdpp/display");',
    "test/other.test.ts": "",
    "vendor/display/package.json": JSON.stringify({ name: "@pdpp/display", main: "src/main.ts" }),
    "vendor/display/src/main.ts": "export const value=1;",
  });
  const files = ["test/consumer.test.ts", "test/other.test.ts"];
  const changes = { addedOrModified: ["reference-implementation/vendor/display/src/main.ts"], deleted: [] };
  const check = () => selectAffectedTests(root, files, changes, { depth: "all" });
  assert.deepEqual((await check()).files, [files[0]]);
  await writeFile(join(root, "vendor/display/package.json"), JSON.stringify({
    name: "@pdpp/display", exports: { ".": { import: "./src/main.ts" } },
  }));
  const condition = await check();
  assert.equal(condition.fallback, true);
  assert.match(condition.reason, /unresolved local import @pdpp\/display/);
  await writeFile(join(root, "vendor/display/package.json"), JSON.stringify({ name: "@pdpp/display", main: "src/main.ts" }));
  await writeFile(join(root, "vendor/display/src/main.ts"), "const value = import('#unproven');");
  const alias = await check();
  assert.equal(alias.fallback, true);
  assert.match(alias.reason, /unresolved local import #unproven/);
});

test("selects a directly changed test", async () => {
  const root = await tree({
    "test/direct.test.ts": "test('x', () => {});",
    "test/other.test.ts": "test('y', () => {});",
  });
  const result = await selectAffectedTests(
    root,
    ["test/direct.test.ts", "test/other.test.ts"],
    {
      addedOrModified: ["reference-implementation/test/direct.test.ts"],
      deleted: [],
    },
  );
  assert.deepEqual(result.files, ["test/direct.test.ts"]);
});

test("selects test-tree inventory tests when a test file is added", async () => {
  const root = await tree({
    "test/new.test.ts": "test('new', () => {});",
    "test/inventory.test.ts": inventorySource,
    "test/other.test.ts": "test('other', () => {});",
  });
  const result = await selectAffectedTests(
    root,
    ["test/new.test.ts", "test/inventory.test.ts", "test/other.test.ts"],
    {
      added: ["reference-implementation/test/new.test.ts"],
      addedOrModified: ["reference-implementation/test/new.test.ts"],
      deleted: [],
    },
  );
  assert.deepEqual(result.files, [
    "test/inventory.test.ts",
    "test/new.test.ts",
  ]);
  assert.match(result.reason, /changed test selects test-tree inventory tests/);
});

test("a removed test file falls back to discovery including inventory tests", async () => {
  const root = await tree({
    "test/inventory.test.ts": inventorySource,
    "test/other.test.ts": "test('other', () => {});",
  });
  const result = await selectAffectedTests(
    root,
    ["test/inventory.test.ts", "test/other.test.ts"],
    {
      addedOrModified: [],
      deleted: ["reference-implementation/test/removed.test.ts"],
    },
  );
  assert.equal(result.fallback, true);
  assert.deepEqual(result.files, [
    "test/inventory.test.ts",
    "test/other.test.ts",
  ]);
});

test("selects a test for a transitive import two hops away with all", async () => {
  const root = await tree({
    "test/a.test.ts": staticImport("../server/one.ts"),
    "server/one.ts": staticImport("./two.ts"),
    "server/two.ts": "export const value = 1;",
  });
  const result = await selectAffectedTests(
    root,
    ["test/a.test.ts"],
    {
      addedOrModified: ["reference-implementation/server/two.ts"],
      deleted: [],
    },
    { depth: "all" },
  );
  assert.deepEqual(result.files, ["test/a.test.ts"]);
});

const rankedTree = () =>
  tree({
    "test/direct.test.ts": staticImport("../server/leaf.ts"),
    "test/twohop.test.ts": staticImport("../server/middle.ts"),
    "test/unrelated.test.ts": "test('u', () => {});",
    "server/middle.ts": staticImport("./leaf.ts"),
    "server/leaf.ts": "export const value = 1;",
  });
const rankedTests = [
  "test/direct.test.ts",
  "test/twohop.test.ts",
  "test/unrelated.test.ts",
];
const leafChange = {
  addedOrModified: ["reference-implementation/server/leaf.ts"],
  deleted: [],
};

test("default depth selects direct importers and ranks the two-hop test behind", async () => {
  const root = await rankedTree();
  const result = await selectAffectedTests(root, rankedTests, leafChange);
  assert.deepEqual(result.files, ["test/direct.test.ts"]);
  assert.equal(result.depth, 1);
  assert.deepEqual(result.countsByDepth, { 1: 1, 2: 1 });
});

test("depth 2 adds the two-hop test", async () => {
  const root = await rankedTree();
  const result = await selectAffectedTests(root, rankedTests, leafChange, {
    depth: 2,
  });
  assert.deepEqual(result.files, ["test/direct.test.ts", "test/twohop.test.ts"]);
});

test("all selects the full closure and omits unrelated tests", async () => {
  const root = await rankedTree();
  const result = await selectAffectedTests(root, rankedTests, leafChange, {
    depth: "all",
  });
  assert.deepEqual(result.files, ["test/direct.test.ts", "test/twohop.test.ts"]);
  assert.equal(result.depth, "all");
});

test("a changed test file is distance 0 and always selected", async () => {
  const root = await rankedTree();
  const result = await selectAffectedTests(
    root,
    rankedTests,
    {
      addedOrModified: ["reference-implementation/test/twohop.test.ts"],
      deleted: [],
    },
    { depth: 0 },
  );
  assert.deepEqual(result.files, ["test/twohop.test.ts"]);
  assert.deepEqual(result.countsByDepth, { 0: 1 });
});

test("a changed module also selects tests whose basename starts with it", async () => {
  const root = await tree({
    "test/records.test.ts": "test('r', () => {});",
    "test/records-extra.test.ts": "test('re', () => {});",
    "test/other.test.ts": staticImport("../server/wrapper.ts"),
    "server/wrapper.ts": staticImport("./records.ts"),
    "server/records.ts": "export const value = 1;",
  });
  const tests = [
    "test/records.test.ts",
    "test/records-extra.test.ts",
    "test/other.test.ts",
  ];
  const change = {
    addedOrModified: ["reference-implementation/server/records.ts"],
    deleted: [],
  };
  const fast = await selectAffectedTests(root, tests, change);
  assert.deepEqual(fast.files, [
    "test/records-extra.test.ts",
    "test/records.test.ts",
  ]);
  const all = await selectAffectedTests(root, tests, change, { depth: "all" });
  assert.deepEqual(all.files, ["test/other.test.ts"]);
});

test("the generic index basename does not match tests by name", async () => {
  const root = await tree({
    "test/index-routes.test.ts": "test('i', () => {});",
    "test/far.test.ts": staticImport("../server/mid.ts"),
    "server/mid.ts": staticImport("../operations/x/index.ts"),
    "operations/x/index.ts": "export const value = 1;",
  });
  const result = await selectAffectedTests(
    root,
    ["test/index-routes.test.ts", "test/far.test.ts"],
    {
      addedOrModified: ["reference-implementation/operations/x/index.ts"],
      deleted: [],
    },
  );
  assert.deepEqual(result.files, []);
});

test("depth selection keeps inventory tests when a test file is added", async () => {
  const root = await tree({
    "test/new.test.ts": "test('new', () => {});",
    "test/inventory.test.ts": inventorySource,
    "test/far.test.ts": staticImport("../server/mid.ts"),
    "server/mid.ts": staticImport("./leaf.ts"),
    "server/leaf.ts": "export const value = 1;",
  });
  const result = await selectAffectedTests(
    root,
    [
      "test/new.test.ts",
      "test/inventory.test.ts",
      "test/far.test.ts",
    ],
    {
      added: ["reference-implementation/test/new.test.ts"],
      addedOrModified: [
        "reference-implementation/test/new.test.ts",
        "reference-implementation/server/leaf.ts",
      ],
      deleted: [],
    },
  );
  assert.deepEqual(result.files, [
    "test/inventory.test.ts",
    "test/new.test.ts",
  ]);
});

test("a fallback keeps full discovery whatever the depth", async () => {
  const root = await rankedTree();
  const result = await selectAffectedTests(
    root,
    rankedTests,
    {
      addedOrModified: ["reference-implementation/package.json"],
      deleted: [],
    },
    { depth: 1 },
  );
  assert.equal(result.fallback, true);
  assert.deepEqual(result.files, rankedTests);
  assert.deepEqual(formatDepthSummary(result), []);
});

test("parses --depth and refuses the removed --all", () => {
  assert.equal(parseDepth([]), 1);
  assert.equal(parseDepth(["--depth", "3"]), 3);
  assert.throws(() => parseDepth(["--depth", "x"]), /non-negative integer/);
  assert.throws(() => parseDepth(["--depth"]), /non-negative integer/);
  assert.throws(() => parseDepth(["--all"]), /no selection is complete/);
});

test("the depth summary prints per-depth counts and the widen command", async () => {
  const root = await rankedTree();
  const result = await selectAffectedTests(root, rankedTests, leafChange);
  const lines = formatDepthSummary(result);
  assert.match(lines[0] ?? "", /d1=1 d2=1 \(closure 2\); depth used: 1/);
  assert.match(lines[1] ?? "", /--depth N .*still heuristic/);
});

test("resolves a .js import to its .ts source", async () => {
  const root = await tree({
    "test/a.test.ts": staticImport("../server/impl.js"),
    "server/impl.ts": "export const value = 1;",
  });
  const result = await selectAffectedTests(root, ["test/a.test.ts"], {
    addedOrModified: ["reference-implementation/server/impl.ts"],
    deleted: [],
  });
  assert.deepEqual(result.files, ["test/a.test.ts"]);
});

test("follows a literal dynamic import", async () => {
  const root = await tree({
    "test/a.test.ts": dynamicImport("../server/later.ts"),
    "server/later.ts": "export const value = 1;",
  });
  const result = await selectAffectedTests(root, ["test/a.test.ts"], {
    addedOrModified: ["reference-implementation/server/later.ts"],
    deleted: [],
  });
  assert.deepEqual(result.files, ["test/a.test.ts"]);
});

test("a JSON asset reached only by new URL falls back", async () => {
  const root = await tree({
    "test/a.test.ts":
      'const path = new URL("../server/config.json", import.meta.url);',
    "server/config.json": '{"enabled":true}',
  });
  const result = await selectAffectedTests(root, ["test/a.test.ts"], {
    addedOrModified: ["reference-implementation/server/config.json"],
    deleted: [],
  });
  assert.deepEqual(result.files, ["test/a.test.ts"]);
  assert.equal(result.fallback, true);
});

test("a changed SQL asset falls back even when a module names it", async () => {
  const root = await tree({
    "test/a.test.ts": staticImport("../server/query.ts"),
    "server/query.ts": 'readFileSync("../sql/schema.sql");',
    "sql/schema.sql": "select 1;",
  });
  const result = await selectAffectedTests(root, ["test/a.test.ts"], {
    addedOrModified: ["reference-implementation/sql/schema.sql"],
    deleted: [],
  });
  assert.deepEqual(result.files, ["test/a.test.ts"]);
  assert.equal(result.fallback, true);
});

test("a changed JSON fixture falls back even when a module names it", async () => {
  const root = await tree({
    "test/a.test.ts": staticImport("../server/query.ts"),
    "server/query.ts": 'readFileSync("fixture.json");',
    "fixtures/fixture.json": '{"value":1}',
  });
  const result = await selectAffectedTests(root, ["test/a.test.ts"], {
    addedOrModified: ["reference-implementation/fixtures/fixture.json"],
    deleted: [],
  });
  assert.deepEqual(result.files, ["test/a.test.ts"]);
  assert.equal(result.fallback, true);
});

test("falls back for an unreferenced asset", async () => {
  const root = await tree({
    "test/a.test.ts": "test('x', () => {});",
    "assets/readme.txt": "x",
  });
  const result = await selectAffectedTests(root, ["test/a.test.ts"], {
    addedOrModified: ["reference-implementation/assets/readme.txt"],
    deleted: [],
  });
  assert.equal(result.fallback, true);
  assert.deepEqual(result.files, ["test/a.test.ts"]);
});

test("falls back for package.json", async () => {
  const root = await tree({ "test/a.test.ts": "test('x', () => {});" });
  const result = await selectAffectedTests(root, ["test/a.test.ts"], {
    addedOrModified: ["reference-implementation/package.json"],
    deleted: [],
  });
  assert.equal(result.fallback, true);
});

test("falls back for a deleted module", async () => {
  const root = await tree({ "test/a.test.ts": "test('x', () => {});" });
  const result = await selectAffectedTests(root, ["test/a.test.ts"], {
    addedOrModified: [],
    deleted: ["reference-implementation/server/gone.ts"],
  });
  assert.equal(result.fallback, true);
  assert.match(result.reason, /deleted module/);
});

test("selects nothing for an empty change set", async () => {
  const root = await tree({ "test/a.test.ts": "test('x', () => {});" });
  const result = await selectAffectedTests(root, ["test/a.test.ts"], {
    addedOrModified: [],
    deleted: [],
  });
  assert.deepEqual(result.files, []);
  assert.equal(result.fallback, false);
});

test("rejects a files-from entry outside standalone discovery", async () => {
  await assert.rejects(
    validateFilesFrom(["server/not-a-test.ts"], ["test/a.test.ts"]),
    /outside test discovery/,
  );
});

test("skips full-suite named mapping finalization for files-from runs", async () => {
  const runner = await readFile(
    new URL("./run-tests.ts", import.meta.url),
    "utf8",
  );
  assert.match(
    runner,
    /if \(\s*filesFromIndex === -1 &&\s*!failed &&/,
  );
});

test("a changed root lockfile falls back to full discovery", async () => {
  const [root, riRoot] = await gitTree({
    "package-lock.json": '{"lockfileVersion":3}',
    "reference-implementation/test/a.test.ts": "test('x', () => {});",
    "reference-implementation/test/b.test.ts": "test('y', () => {});",
  });
  await writeFile(join(root, "package-lock.json"), '{"lockfileVersion":4}');
  const result = await selectAffectedTests(
    riRoot,
    ["test/a.test.ts", "test/b.test.ts"],
    collectChangeSet(riRoot, "HEAD"),
  );
  assert.equal(result.fallback, true);
  assert.deepEqual(result.files, ["test/a.test.ts", "test/b.test.ts"]);
});

test("a changed root package.json falls back to full discovery", async () => {
  const [root, riRoot] = await gitTree({
    "package.json": '{"name":"root"}',
    "reference-implementation/test/a.test.ts": "test('x', () => {});",
  });
  await writeFile(join(root, "package.json"), '{"name":"changed"}');
  const result = await selectAffectedTests(
    riRoot,
    ["test/a.test.ts"],
    collectChangeSet(riRoot, "HEAD"),
  );
  assert.equal(result.fallback, true);
});

test("a changed file unrelated to the RI does not force a fallback", async () => {
  const [root, riRoot] = await gitTree({
    "docs/note.md": "a",
    "reference-implementation/test/a.test.ts": "test('x', () => {});",
  });
  await writeFile(join(root, "docs/note.md"), "b");
  const result = await selectAffectedTests(
    riRoot,
    ["test/a.test.ts"],
    collectChangeSet(riRoot, "HEAD"),
  );
  assert.equal(result.fallback, false);
  assert.deepEqual(result.files, []);
});

test("a renamed test file triggers the test-tree inventory tests", async () => {
  const body = "test('same body so git detects a rename', () => {});\n".repeat(
    20,
  );
  const [root, riRoot] = await gitTree({
    "reference-implementation/test/old-name.test.ts": body,
    "reference-implementation/test/inventory.test.ts": inventorySource,
    "reference-implementation/test/other.test.ts": "test('o', () => {});",
  });
  git(
    root,
    "mv",
    "reference-implementation/test/old-name.test.ts",
    "reference-implementation/test/new-name.test.ts",
  );
  const result = await selectAffectedTests(
    riRoot,
    ["test/new-name.test.ts", "test/inventory.test.ts", "test/other.test.ts"],
    collectChangeSet(riRoot, "HEAD"),
  );
  assert.equal(result.fallback, true);
  assert.match(result.reason, /deleted module/);
  assert.ok(result.files.includes("test/inventory.test.ts"));
});

test("a changed asset read by several modules falls back", async () => {
  const root = await tree({
    "test/a.test.ts": staticImport("../server/a.ts"),
    "test/b.test.ts": staticImport("../server/b.ts"),
    "server/a.ts": 'readFileSync("shared.sql");',
    "server/b.ts": 'readFileSync("shared.sql");',
    "sql/shared.sql": "select 1;",
  });
  const result = await selectAffectedTests(
    root,
    ["test/a.test.ts", "test/b.test.ts"],
    {
      addedOrModified: ["reference-implementation/sql/shared.sql"],
      deleted: [],
    },
    { depth: "all" },
  );
  assert.deepEqual(result.files, ["test/a.test.ts", "test/b.test.ts"]);
  assert.equal(result.fallback, true);
});

test("a JSON asset with an import edge falls back", async () => {
  const root = await tree({
    "test/a.test.ts": staticImport("../server/a.ts"),
    "test/b.test.ts": staticImport("../server/b.ts"),
    "server/a.ts": `import data from "../fixtures/data.json";`,
    "server/b.ts": 'readFileSync("data.json");',
    "fixtures/data.json": '{"v":1}',
  });
  const result = await selectAffectedTests(
    root,
    ["test/a.test.ts", "test/b.test.ts"],
    {
      addedOrModified: ["reference-implementation/fixtures/data.json"],
      deleted: [],
    },
    { depth: "all" },
  );
  assert.deepEqual(result.files, ["test/a.test.ts", "test/b.test.ts"]);
  assert.equal(result.fallback, true);
});

test("a non-JSON asset with a URL reader falls back", async () => {
  const root = await tree({
    "test/a.test.ts": staticImport("../server/a.ts"),
    "test/b.test.ts": staticImport("../server/b.ts"),
    "server/a.ts": 'const template = new URL("../fixtures/template.txt", import.meta.url);',
    "server/b.ts": 'readFileSync("fixtures/template.txt");',
    "fixtures/template.txt": "hello",
  });
  const result = await selectAffectedTests(
    root,
    ["test/a.test.ts", "test/b.test.ts"],
    {
      addedOrModified: ["reference-implementation/fixtures/template.txt"],
      deleted: [],
    },
    { depth: "all" },
  );
  assert.deepEqual(result.files, ["test/a.test.ts", "test/b.test.ts"]);
  assert.equal(result.fallback, true);
});

test("a file name in a comment never narrows an asset change", async () => {
  // The real reader builds the asset path at run time; a comment that merely
  // names the file must not stand in for it and suppress the fallback.
  const root = await tree({
    "test/a.test.ts": staticImport("../server/a.ts"),
    "test/b.test.ts": staticImport("../server/b.ts"),
    "server/a.ts": '// formerly loaded "other/template.txt"\nexport const a = 1;',
    "server/b.ts": 'readFileSync(["tem", "plate.txt"].join(""));',
    "fixtures/template.txt": "hello",
  });
  const result = await selectAffectedTests(
    root,
    ["test/a.test.ts", "test/b.test.ts"],
    {
      addedOrModified: ["reference-implementation/fixtures/template.txt"],
      deleted: [],
    },
    { depth: "all" },
  );
  assert.equal(result.fallback, true);
  assert.deepEqual(result.files, ["test/a.test.ts", "test/b.test.ts"]);
});

test("a literal require in a CommonJS module is an import edge", async () => {
  const root = await tree({
    "test/a.test.ts": staticImport("../server/a.cjs"),
    "test/b.test.ts": staticImport("../server/b.ts"),
    "server/a.cjs": 'const leaf = require("./leaf.cjs");',
    "server/leaf.cjs": "module.exports = 1;",
    "server/b.ts": "export const b = 1;",
  });
  const result = await selectAffectedTests(
    root,
    ["test/a.test.ts", "test/b.test.ts"],
    {
      addedOrModified: ["reference-implementation/server/leaf.cjs"],
      deleted: [],
    },
    { depth: "all" },
  );
  assert.equal(result.fallback, false);
  assert.deepEqual(result.files, ["test/a.test.ts"]);
});

test("an edited existing test also selects the test-tree inventory tests", async () => {
  const root = await tree({
    "test/edited.test.ts": "test('edited', () => {}); // initPostgresStorage",
    "test/inventory.test.ts": inventorySource,
    "test/other.test.ts": "test('other', () => {});",
  });
  const result = await selectAffectedTests(
    root,
    ["test/edited.test.ts", "test/inventory.test.ts", "test/other.test.ts"],
    {
      addedOrModified: ["reference-implementation/test/edited.test.ts"],
      deleted: [],
    },
  );
  assert.deepEqual(result.files, ["test/edited.test.ts", "test/inventory.test.ts"]);
});

// Known recall gap, kept visible on purpose: a static graph cannot see an
// import whose specifier is computed at run time, so the second consumer of a
// changed leaf module is not selected. This test pins the gap as it is (it
// does not use `todo`, whose failing body the RI reporter counts as a failed
// event); if selection learns to see the consumer, update it.
// test:fast is an edit-loop heuristic; the full RI gate is the backstop.
test("known gap: a variable import of a changed module is not selected", async () => {
  const root = await tree({
    "test/a.test.ts": staticImport("../server/leaf.ts"),
    "test/b.test.ts": 'const name = "../server/" + "leaf.ts"; await import(name);',
    "server/leaf.ts": "export const leaf = 1;",
  });
  const result = await selectAffectedTests(
    root,
    ["test/a.test.ts", "test/b.test.ts"],
    {
      addedOrModified: ["reference-implementation/server/leaf.ts"],
      deleted: [],
    },
    { depth: "all" },
  );
  assert.equal(result.fallback, false);
  assert.deepEqual(result.files, ["test/a.test.ts"]);
});
