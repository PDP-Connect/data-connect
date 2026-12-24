// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { getProductIdentity } from "./product-identity.ts"

test("the console product identity is always DataConnect", () => {
  const identity = getProductIdentity()
  assert.equal(identity.name, "DataConnect")
  assert.equal(identity.protocolName, "PDPP")
  const config = new URL("../../../../../../src-tauri/tauri.conf.json", import.meta.url)
  assert.equal(identity.version, JSON.parse(readFileSync(config, "utf8")).version, "the released version")
})
