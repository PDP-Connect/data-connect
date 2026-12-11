// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { planTypedText } from "./stream-typed-text";

// Regression: typing "tester" quickly reached the remote form as "sseeer".
// Each typed character was sent as its own clipboard paste (set clipboard,
// press Ctrl+V). The remote applied a later clipboard value to an earlier
// paste, so letters were dropped and doubled. Typed characters are key
// presses, which the remote applies in the order sent.
test("typed characters become one key press each, in the order typed", () => {
  const plan = planTypedText("tester");
  assert.deepEqual(plan, {
    kind: "keys",
    keys: [0x74, 0x65, 0x73, 0x74, 0x65, 0x72].map((keysym) => ({ keysym, shift: false })),
  });
});

// The remote presses the key a keysym sits on without Shift, so "T" arrived as "t".
test("capitals and shifted symbols are typed with Shift held, digits and unshifted symbols are not", () => {
  assert.deepEqual(planTypedText("A1!@-"), {
    kind: "keys",
    keys: [
      { keysym: 0x41, shift: true },
      { keysym: 0x31, shift: false },
      { keysym: 0x21, shift: true },
      { keysym: 0x40, shift: true },
      { keysym: 0x2d, shift: false },
    ],
  });
});

test("characters beyond Latin-1 use the unicode keysym range", () => {
  assert.deepEqual(planTypedText("é€"), {
    kind: "keys",
    keys: [
      { keysym: 0xe9, shift: false },
      { keysym: 0x010020ac, shift: false },
    ],
  });
});

test("text with a line break or control character is pasted whole", () => {
  assert.deepEqual(planTypedText("a\nb"), { kind: "paste" });
  assert.deepEqual(planTypedText("a\tb"), { kind: "paste" });
});

test("empty text has nothing to type", () => {
  assert.deepEqual(planTypedText(""), { kind: "paste" });
});

test("the keyboard's sendText sends typed text as key presses before it considers a paste", async () => {
  const shim = await readFile(fileURLToPath(new URL("./neko-client-api-shim.ts", import.meta.url)), "utf8");
  const sendText = shim.slice(shim.indexOf("sendText(text: string)"));
  assert.ok(sendText.indexOf("planTypedText(text)") !== -1);
  assert.ok(sendText.indexOf("typeNekoKeyForAdapter(key)") < sendText.indexOf("pasteTextIntoNeko(text"));
});
