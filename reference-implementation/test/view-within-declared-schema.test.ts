// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { validateConnectorManifest } from "../server/connector-manifest-validation.ts";

function manifestWithView(fields: string[]) {
  return {
    connector_key: "test-view",
    streams: [{
      name: "items",
      primary_key: ["id"],
      schema: { properties: { id: { type: "string" }, label: { type: "string" } } },
      views: [{ id: "summary", fields }],
    }],
  };
}

test("a view on a declared field is a valid connector manifest", () => {
  assert.doesNotThrow(() => validateConnectorManifest(manifestWithView(["label"])));
});

test("a view must name only declared schema fields", () => {
  assert.throws(() => validateConnectorManifest(manifestWithView(["not_declared"])), /references unknown fields/);
});
