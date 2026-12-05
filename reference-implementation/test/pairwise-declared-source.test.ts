// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { declaredSourceForConnector } from "../server/index.ts";

const manifest = { source_declaration: { declaration_version: "v1", source: { id: "source-a" } } };

test("a registered connector with a declaration declares its source", async () => {
  assert.deepEqual(await declaredSourceForConnector("c", null, async () => manifest), {
    declarationVersion: "v1",
    sourceId: "source-a",
  });
});

test("a connector that is not registered declares nothing", async () => {
  const notFound = Object.assign(new Error("Unknown connector: c"), { code: "not_found" });
  assert.equal(await declaredSourceForConnector("c", null, async () => Promise.reject(notFound)), null);
});

test("a manifest without a declaration declares nothing", async () => {
  assert.equal(await declaredSourceForConnector("c", null, async () => ({})), null);
});

test("failing to read the manifest is a failure, not an undeclared connector", async () => {
  await assert.rejects(
    declaredSourceForConnector("c", null, async () => Promise.reject(new Error("storage is down"))),
    /storage is down/u
  );
});
