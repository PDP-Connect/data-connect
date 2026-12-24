// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { ownerConnectionReadHandles, projectOwnerListHandles } from "../server/owner-connection-read-handles.ts";

test("use owner read handles only for the accounts named by introspection", () => {
  const handles = ownerConnectionReadHandles({
    pdpp_instance_bindings: [
      { instance_id: "owner-mail", rs_instance: "mail-account", source_id: "mail" },
      { instance_id: "owner-calendar", rs_instance: "calendar-account", source_id: "calendar" },
    ],
  });
  assert.equal(handles.get("mail-account"), "owner-mail");
  assert.equal(handles.get("calendar-account"), "owner-calendar");
  assert.equal(handles.get("other-account"), undefined);
  assert.deepEqual([...ownerConnectionReadHandles(undefined)], []);
});

test("owner list projection preserves stored connection id and data, and uses the recorded handle on records and tombstones", () => {
  const owner = { pdpp_instance_bindings: [{ instance_id: "owner-mail", rs_instance: "mail-account", source_id: "mail" }] };
  const record = { object: "record", id: "r1", instance_id: "mail-account", connection_id: "mail-account", data: { instance_id: "application-value" } };
  const tombstone = { object: "record", id: "r2", instance_id: "mail-account", deleted: true };
  const body = { data: [record, tombstone], has_more: false };
  assert.deepEqual(projectOwnerListHandles(body, owner), { data: [{ ...record, instance_id: "owner-mail" }, { ...tombstone, instance_id: "owner-mail" }], has_more: false });
  const child = { object: "record", id: "child", connection_id: "mail-account" };
  const expanded = { ...record, expanded: { children: { object: "list", data: [child] } } };
  assert.deepEqual(projectOwnerListHandles({ data: [expanded] }, owner), {
    data: [{
      ...expanded,
      instance_id: "owner-mail",
      expanded: { children: { object: "list", data: [{ ...child, instance_id: "owner-mail" }] } },
    }],
  });
});

test("a connection without a handle keeps its stored id, so the owner still reads an ended connection", () => {
  const owner = { pdpp_instance_bindings: [{ instance_id: "owner-mail", rs_instance: "mail-account", source_id: "mail" }] };
  const ended = { object: "record", id: "r1", instance_id: "ended-account", connection_id: "ended-account", data: {} };
  assert.deepEqual(projectOwnerListHandles({ data: [ended] }, owner), { data: [ended] });
});
