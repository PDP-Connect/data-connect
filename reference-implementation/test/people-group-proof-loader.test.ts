// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { loadGroupProofsFrom } from "./helpers/people/group-proofs/index.ts";

test("the group proof loader runs every module in a folder, in name order, and skips index and helpers", async () => {
  // A folder with a space in its name: the loader must build file addresses, not re-encode paths.
  const dir = join(mkdtempSync(join(tmpdir(), "group proofs ")), "proofs");
  mkdirSync(dir);
  writeFileSync(join(dir, "b-second.ts"), 'export default async () => "second";\n');
  writeFileSync(join(dir, "a-first.ts"), 'export default async () => "first";\n');
  writeFileSync(join(dir, "_helper.ts"), "throw new Error('a _ helper must not load');\n");
  writeFileSync(join(dir, "index.ts"), "throw new Error('index must not load');\n");
  const proofs = await loadGroupProofsFrom(pathToFileURL(`${dir}/`));
  assert.deepEqual(await Promise.all(proofs.map((proof) => proof({} as never))), ["first", "second"]);
});

test("a module that does not default-export a proof is refused by name", async () => {
  const dir = join(mkdtempSync(join(tmpdir(), "group-proofs-")), "proofs");
  mkdirSync(dir);
  writeFileSync(join(dir, "bad.ts"), "export const nothing = 1;\n");
  await assert.rejects(loadGroupProofsFrom(pathToFileURL(`${dir}/`)), /bad\.ts: default-export a GroupProof/);
});
