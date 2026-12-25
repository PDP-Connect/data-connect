// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import test from "node:test"
import { DATACONNECT_PRODUCT_IDENTITY } from "./product-identity.ts"

test("the shared console identity is always DataConnect", () => {
  assert.deepEqual(DATACONNECT_PRODUCT_IDENTITY, {
    build: "operator console",
    description: "Your personal data and the apps that can use it, in one place you control.",
    name: "DataConnect",
    protocolName: "PDPP",
    version: DATACONNECT_PRODUCT_IDENTITY.version,
  })
  assert.match(DATACONNECT_PRODUCT_IDENTITY.version, /^\d+\.\d+\.\d+$/)
})
