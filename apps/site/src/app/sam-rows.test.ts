// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { SAM_MOMENTS } from "../../../../e2e/scenes/scenes/site-person.ts";
import { declaredFields, samRows } from "./sam-rows.ts";

const ids = SAM_MOMENTS.flatMap((moment) => ("recordIds" in moment ? moment.recordIds : []));

test("a row shows nothing its source's manifest does not declare: the rows are the same from declared fields alone", async () => {
  const declared = await samRows(ids, true);
  const everything = await samRows(ids, false);
  assert.ok(declared.length > 0);
  assert.deepEqual(declared, everything);
});

test("the sources the page draws declare the fields the app names rows from", () => {
  assert.ok(declaredFields("ynab", "transactions").includes("account_name"));
  assert.ok(declaredFields("gmail", "messages").includes("subject"));
  assert.ok(declaredFields("groupme", "group_messages").includes("text"));
  // Apple Contacts' manifest is named "apple-contacts", its folder "apple_contacts": the fields are found by the folder.
  assert.ok(declaredFields("apple_contacts", "contacts").includes("display_name"));
  assert.ok(declaredFields("amazon", "orders").includes("order_total_cents"));
});

test("every row has a title, a source and a date", async () => {
  for (const row of await samRows(ids)) {
    assert.ok(row.name.length > 0 && row.source.length > 0 && row.date.length > 0, `${row.key} is missing text`);
  }
});
