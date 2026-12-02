// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { test } from "node:test"
import { publicOriginHeaders } from "./public-origin.ts"
import { resolveReferenceBrowserOrigin } from "../../reference-implementation/server/reference-topology.ts"

test("a scene forwards the public proxy address through the product's origin precedence", () => {
  const headers = publicOriginHeaders("https://data.scene.example:8443")
  assert.equal(resolveReferenceBrowserOrigin({
    explicitOrigin: "http://127.0.0.1:18702",
    requestOrigin: `${headers["x-forwarded-proto"]}://${headers["x-forwarded-host"]}`,
  }), "https://data.scene.example:8443")
  assert.deepEqual(publicOriginHeaders(), {})
})
