// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { ownerConnectionReadHandles } from "../server/owner-connection-read-handles.ts";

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
