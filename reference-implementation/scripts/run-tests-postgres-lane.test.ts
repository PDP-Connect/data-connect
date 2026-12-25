// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { POSTGRES_FILES_ONLY_ENV, postgresLaneFiles, shardedFiles, TEST_CODE_DIRS } from "./run-tests-postgres-lane.ts";
import { riConfiguredNamedSkipMappingIdentities } from "./test-accounting/receipt.ts";

const referenceRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const repository = dirname(referenceRoot);
// Spelled in two parts, so that this file does not name the setting itself.
const SETTING = ["PDPP_TEST", "POSTGRES_URL"].join("_");

test("a file stays in the PostgreSQL lane when anything it reaches can notice the lane", (t) => {
  const root = mkdtempSync(join(tmpdir(), "postgres-lane-files-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  for (const dir of TEST_CODE_DIRS) mkdirSync(join(root, dir, "helpers"), { recursive: true });
  mkdirSync(join(root, "reference-implementation/server"));
  const write = (path: string, source: string) => writeFileSync(join(root, "reference-implementation", path), source);
  const reads = `process.env.${SETTING};`;
  write("server/product.ts", reads);
  write("test/helpers/database.ts", reads);
  write("test/helpers/between.ts", 'export * from "./database.ts";');
  write("test/helpers/nothing.ts", "export {};");
  write("scripts/child.ts", reads);
  write("../e2e/harness.mjs", reads);

  const noticing = {
    "test/reads-it.test.ts": reads,
    "test/names-a-server.test.ts": 'connect("postgres://127.0.0.1/x");',
    "test/through-helpers.test.ts": 'import "./helpers/between.ts";',
    "test/js-spelling.test.ts": 'import "./helpers/between.js";',
    "test/starts-a-script.test.ts": 'spawn("node", [join(root, "scripts", "child.ts")]);',
    "test/uses-the-harness.test.ts": 'import "../../e2e/harness.mjs";',
    "test/runs-another-test.test.ts": 'spawn("node", ["--test", "test/reads-it.test.ts"]);',
    "test/computed-import.test.ts": "await import(path);",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the text is the source of a made-up test file.
    "test/computed-in-a-template.test.ts": "await import(`./helpers/${name}.ts`);",
    "test/computed-require.test.ts": "require(path);",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the text is the source of a made-up test file.
    "test/computed-script.test.ts": 'spawn("node", [`${dir}/child-${name}.mjs`]);',
    "test/computed-setting.test.ts": "process.env[name];",
    "test/import-of-no-file.test.ts": 'import { a } from "./helpers/not-there.ts";',
    "test/skip-in-the-receipt.test.ts": `test(${JSON.stringify(riConfiguredNamedSkipMappingIdentities("postgres")[0])});`,
  };
  const blind = {
    "test/plain.test.ts": 'import "./helpers/nothing.ts";\nprocess.env["HOME"];',
    "test/only-the-product.test.ts": 'import "../server/product.ts";',
    "test/only-a-comment.test.ts": `// ${SETTING}, see test/reads-it.test.ts\n/**\n * ${SETTING}\n */`,
  };
  const files = { ...noticing, ...blind };
  for (const [path, source] of Object.entries(files)) write(path, source);

  const rootOfReference = join(root, "reference-implementation");
  assert.deepEqual(postgresLaneFiles(rootOfReference, Object.keys(files)), Object.keys(noticing));

  // Left out only where the workflow asks for it, and never from the default lane.
  const all = Object.keys(files);
  const asked = { [POSTGRES_FILES_ONLY_ENV]: "1" };
  assert.deepEqual(shardedFiles(rootOfReference, all, "postgres", asked), Object.keys(noticing));
  assert.deepEqual(shardedFiles(rootOfReference, all, "postgres", {}), all);
  assert.deepEqual(shardedFiles(rootOfReference, all, "postgres", { [POSTGRES_FILES_ONLY_ENV]: "0" }), all);
  assert.deepEqual(shardedFiles(rootOfReference, all, "memory-default", asked), all);
});

test("a file that starts to use PostgreSQL is back in the lane without anybody listing it", (t) => {
  const root = mkdtempSync(join(tmpdir(), "postgres-lane-moves-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  for (const dir of TEST_CODE_DIRS) mkdirSync(join(root, dir, "helpers"), { recursive: true });
  const reference = join(root, "reference-implementation");
  const helper = join(reference, "test/helpers/shared.ts");
  writeFileSync(join(reference, "test/a.test.ts"), 'import "./helpers/shared.ts";');
  writeFileSync(helper, "export const a = 1;");
  assert.deepEqual(postgresLaneFiles(reference, ["test/a.test.ts"]), []);
  // Only the helper changes, as when somebody gives it a PostgreSQL case; the test file itself stays the same.
  writeFileSync(helper, `export const a = process.env.${SETTING};`);
  assert.deepEqual(postgresLaneFiles(reference, ["test/a.test.ts"]), ["test/a.test.ts"]);
});

test("the product files that read a lane setting are the known ones", () => {
  // postgresLaneFiles does not look into the product, because the product takes PostgreSQL only from an address it is
  // given. These four read a lane setting all the same: to clean up after a test, or to refuse a database that is not
  // a test database once they have such an address. Before you add a file here, make sure that it does nothing
  // different in the PostgreSQL lane when it was given no address. If it does, postgresLaneFiles must follow it.
  const paths = execFileSync(
    "git",
    ["grep", "-lE", "PDPP_TEST_(POSTGRES|PROFILE|PGVECTOR|SANDBOX_PG)|TEST_SANDBOX_PG", "--", "*.ts", "*.tsx", "*.mts", "*.mjs", "*.js", "*.cjs", "*.rs"],
    { cwd: repository, encoding: "utf8" }
  );
  const product = paths
    .split("\n")
    .filter((path) => path !== "" && !path.includes(".test.") && !TEST_CODE_DIRS.some((dir) => path.startsWith(`${dir}/`)));
  assert.deepEqual(product, [
    "reference-implementation/server/db.ts",
    "reference-implementation/server/index.ts",
    "reference-implementation/server/postgres-storage.ts",
    "reference-implementation/server/postgres-test-database-guard.ts",
  ]);
});
