// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import { callerReadableFields } from "../server/routes/rs-read.ts";
import {
  fieldsNotInGrantMessage,
  readableFieldNames,
  readableFieldNamesOfScope,
  readableFieldsHint,
  unknownFieldMessage,
} from "../server/readable-fields.ts";

const manifestStream = { schema: { properties: { id: {}, secret: {}, total: {} } } };

test("a grant lists its own fields; the owner lists the declared ones", () => {
  assert.deepEqual(readableFieldNames(manifestStream, { fields: ["id", "total"] }), ["id", "total"]);
  assert.deepEqual(readableFieldNames(manifestStream, null), ["id", "secret", "total"]);
  assert.deepEqual(readableFieldNamesOfScope(["id"], manifestStream), ["id"]);
  assert.deepEqual(readableFieldNamesOfScope(null, manifestStream), ["id", "secret", "total"]);
});

test("an unknown-field error names the wrong field and then the readable ones", () => {
  const message = unknownFieldMessage(["sort?"], ["id", "total"]);
  assert.ok(message.startsWith("Unknown field: sort?. This stream's readable fields: id, total. "));
  assert.ok(message.includes('after "fields=" in the schema result'));
  assert.ok(message.includes("sort, expand or limit are not fields"));
  assert.ok(
    fieldsNotInGrantMessage(["id"]).startsWith(
      "Fields are not in this grant. This stream's readable fields: id. "
    )
  );
});

test("a client with no matching stream grant gets no manifest field names", () => {
  const stream = {
    name: "private_stream",
    schema: { properties: { manifest_only_marker: {}, id: {} } },
  };
  const clientWithoutStreamGrant = {
    pdpp_token_kind: "client",
    grant: { streams: [] },
  } as Parameters<typeof callerReadableFields>[0];
  const message = fieldsNotInGrantMessage(callerReadableFields(clientWithoutStreamGrant, stream));
  assert.equal(message, "Fields are not in this grant.");
  assert.ok(!message.includes("manifest_only_marker"));
  const clientWithStreamGrant = {
    pdpp_token_kind: "client",
    grant: { streams: [{ fields: ["id"], name: "private_stream" }] },
  } as Parameters<typeof callerReadableFields>[0];
  assert.deepEqual(callerReadableFields(clientWithStreamGrant, stream), ["id"]);
});

test("client unknown-field hints list only granted fields still declared by the stream", () => {
  const stream = {
    name: "private_stream",
    schema: { properties: { id: {}, manifest_only_marker: {} } },
  };
  const client = {
    pdpp_token_kind: "client",
    grant: { streams: [{ fields: ["id", "removed_from_stream"], name: "private_stream" }] },
  } as Parameters<typeof callerReadableFields>[0];

  assert.deepEqual(callerReadableFields(client, stream), ["id"]);
});

test("the list stops at 40 names and says how many more", () => {
  const names = Array.from({ length: 45 }, (_, index) => `f${index}`);
  const hint = readableFieldsHint(names);
  assert.ok(hint.includes("f39"));
  assert.ok(!hint.includes("f40"));
  assert.ok(hint.includes("and 5 more; call schema"));
  assert.ok(!readableFieldsHint(names.slice(0, 40)).includes("more; call schema"));
});

test("no readable names, no list", () => {
  assert.equal(readableFieldsHint([]), "");
  assert.equal(unknownFieldMessage(["x"], []), "Unknown field: x.");
});
