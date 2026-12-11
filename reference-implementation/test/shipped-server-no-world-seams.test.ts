// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { closeTestServer } from "./helpers/close-test-server.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const entry = resolve(root, "reference-implementation/server/index.ts");

// Like e2e/scenes/world-facts.test.ts, follow the source graph, including
// type-only imports, exports, and literal dynamic imports. Resolve workspace
// packages too; third-party code outside this checkout is not a scene hook.
function importsFrom(entryFile: string): Set<string> {
  const files = new Set<string>();
  const queue = [entryFile];
  while (queue.length) {
    const file = queue.pop()!;
    if (files.has(file)) continue;
    files.add(file);
    for (const spec of ts.preProcessFile(readFileSync(file, "utf8"), true, true).importedFiles) {
      const module = ts.resolveModuleName(spec.fileName, file, {
        allowImportingTsExtensions: true,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
      }, ts.sys).resolvedModule;
      assert.ok(module || !spec.fileName.startsWith("."), `unresolved local import ${spec.fileName} from ${file}`);
      if (!module) continue;
      const target = realpathSync(module.resolvedFileName);
      if (relative(root, target).startsWith("..") || target.split(sep).includes("node_modules")) continue;
      queue.push(target);
    }
  }
  return files;
}

test("shipped server import graph excludes scene hooks transitively", () => {
  const files = importsFrom(entry);
  assert.ok(files.has(resolve(dirname(entry), "connector-install/index.ts")), "walker must reach the install service");
  assert.ok(files.size > 100, "walker must traverse the real server graph");
  assert.deepEqual([...files].filter(file => /world-seams\.ts$|\/e2e\/scenes\//.test(file.split(sep).join("/"))), []);
  for (const file of files) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /PDPP_SCENE_WORLD/, `shipped code reads scene configuration: ${file}`);
  }
});

test("shipped startup never reads scene hooks with NODE_ENV unset, development or production", async () => {
  const { startServer } = await import("../server/index.ts");
  const previousFlag = process.env.PDPP_SCENE_WORLD;
  const previousEnv = process.env.NODE_ENV;
  process.env.PDPP_SCENE_WORLD = "1";
  try {
    for (const env of [undefined, "development", "production"]) {
      if (env === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = env;
      // A legacy caller cannot smuggle hooks into shipped startup, even with
      // the flag set. Reading this property is already a boundary violation.
      const options = {
        asPort: 0,
        rsPort: 0,
        dbPath: ":memory:",
        quiet: true,
        ownerAuthPassword: "",
        get worldSeams(): never { throw new Error("shipped startup consulted scene hooks"); },
      };
      const server = await startServer(options);
      try {
        const response = await fetch(`http://127.0.0.1:${server.asPort}/.well-known/oauth-authorization-server`);
        assert.equal(response.status, 200);
        await response.body?.cancel();
      } finally {
        await closeTestServer(server);
      }
    }
  } finally {
    if (previousFlag === undefined) delete process.env.PDPP_SCENE_WORLD;
    else process.env.PDPP_SCENE_WORLD = previousFlag;
    if (previousEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousEnv;
  }
});
