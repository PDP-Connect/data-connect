// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import test from "node:test"
import { ReferenceServerUnreachableError } from "../lib/reference-server-unreachable.ts"
import { REPORTED_FAILURE_WORDS, settingFailureWords } from "./desktop-settings-words.ts"

test("a failed desktop setting never shows the error's own text", () => {
  const unreachable = new ReferenceServerUnreachableError("Cannot reach resource server at http://127.0.0.1:7662", new Error("ECONNREFUSED"))
  assert.equal(settingFailureWords(unreachable), "DataConnect could not be reached, so the change was not saved. Try again.")
  for (const err of [new Error("app config request failed (500)"), "string", null, undefined]) {
    assert.equal(settingFailureWords(err), "The change could not be saved. Try again.")
  }
  assert.doesNotMatch(`${settingFailureWords(unreachable)}${REPORTED_FAILURE_WORDS}`, /127\.0\.0\.1|resource server|\(\d{3}\)/)
})
