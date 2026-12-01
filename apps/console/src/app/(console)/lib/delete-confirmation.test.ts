// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { deleteRefusal, ERASE_CHOICE } from "./delete-confirmation.ts";

test("a delete without the erase choice is refused", () => {
  assert.match(deleteRefusal({ choice: "", typedName: "Steam", resolvedName: "Steam" }) ?? "", /Nothing was erased/);
  assert.match(deleteRefusal({ choice: "keep", typedName: "Steam", resolvedName: "Steam" }) ?? "", /Nothing was erased/);
});

test("a delete with a wrong name, or no resolvable name, is refused", () => {
  assert.match(deleteRefusal({ choice: ERASE_CHOICE, typedName: "Stem", resolvedName: "Steam" }) ?? "", /Nothing was erased/);
  assert.match(deleteRefusal({ choice: ERASE_CHOICE, typedName: "Steam", resolvedName: null }) ?? "", /Nothing was erased/);
});

test("the erase choice with the exact name may go ahead", () => {
  assert.equal(deleteRefusal({ choice: ERASE_CHOICE, typedName: "Steam", resolvedName: "Steam" }), null);
});

test("the delete action asks the guard before it erases, with the name the server resolves", async () => {
  const src = await readFile(fileURLToPath(new URL("../sources/[connector]/actions.ts", import.meta.url)), "utf8");
  const action = src.slice(src.indexOf("export async function deleteConnectionAction"));
  const guard = action.indexOf("deleteRefusal(");
  const erase = action.indexOf("deleteConnectionWithRunCancel(");
  assert.ok(guard > 0 && erase > guard, "the guard runs before the delete");
  assert.match(action, /formData\.get\("remove_choice"\)/);
  assert.match(action, /formData\.get\("typed_name"\)/);
  assert.match(action, /connectionDisplayName\(summary\.display_name, summary\.connector_display_name, summary\.connector_id\)/);
});
