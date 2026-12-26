// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { connectionForRemoval, deleteRefusal, ERASE_CHOICE } from "./delete-confirmation.ts";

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

test("a form that said there is nothing to erase needs no name, but still a source and the erase choice", () => {
  const input = { choice: ERASE_CHOICE, nothingToErase: true, resolvedName: "Steam", typedName: "" };
  assert.equal(deleteRefusal(input), null);
  assert.match(deleteRefusal({ ...input, resolvedName: null }) ?? "", /Nothing was erased/);
  assert.match(deleteRefusal({ ...input, choice: "keep" }) ?? "", /Nothing was erased/);
});

test("the delete action asks the guard before it erases, with the name the server resolves", async () => {
  const src = await readFile(fileURLToPath(new URL("../sources/[connector]/actions.ts", import.meta.url)), "utf8");
  const action = src.slice(src.indexOf("export async function deleteConnectionAction"));
  const guard = action.indexOf("deleteRefusal(");
  const erase = action.indexOf("deleteConnectionWithRunCancel(");
  assert.ok(guard > 0 && erase > guard, "the guard runs before the delete");
  assert.match(action, /formData\.get\("remove_choice"\)/);
  assert.match(action, /formData\.get\("typed_name"\)/);
  assert.match(action, /sourceOwnName\(summary, connectionDisplayName\(null, summary\.connector_display_name, summary\.connector_id\)\)/);
});

test("a connection whose instance id differs from its connection id is found by its connection id only", () => {
  const summaries = [{ connection_id: "cin_canonical", connector_instance_id: "inst_alias" }, { connection_id: "cin_other", connector_instance_id: "inst_other" }];
  assert.equal(connectionForRemoval(summaries, "cin_canonical"), summaries[0]);
  assert.equal(connectionForRemoval(summaries, "inst_alias"), null);
});

test("with differing ids the erase choice and the right name delete, and nothing else does", () => {
  const summaries = [{ connection_id: "cin_canonical", connector_instance_id: "inst_alias", name: "Steam" }];
  const found = connectionForRemoval(summaries, "cin_canonical");
  assert.ok(found);
  assert.equal(deleteRefusal({ choice: ERASE_CHOICE, typedName: "Steam", resolvedName: found.name }), null);
  assert.notEqual(deleteRefusal({ choice: "", typedName: "Steam", resolvedName: found.name }), null);
  assert.notEqual(deleteRefusal({ choice: ERASE_CHOICE, typedName: "Stem", resolvedName: found.name }), null);
});

test("the remove forms post the canonical connection id, and the action looks it up with that one id", async () => {
  const dir = fileURLToPath(new URL("../sources/[connector]/", import.meta.url));
  const page = await readFile(`${dir}source-page.tsx`, "utf8");
  const remove = page.slice(page.indexOf('section="remove"'));
  assert.match(remove.slice(0, remove.indexOf("/>")), /connectionId=\{connectionId\}/);
  const actions = await readFile(`${dir}actions.ts`, "utf8");
  assert.match(actions, /connectionForRemoval\(summaries\.data, connectionId\)/);
});
