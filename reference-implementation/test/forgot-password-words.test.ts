// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { adminName, FORGOT_PASSWORD_WORDS } from "../server/forgot-password-words.ts";

// Risk: one role called by four names across pages (the person's name, an admin, whoever installed, the person who manages).
// Oracle: the one function every page asks, and the words the sign-in pages are built from it.
test("the role is the name where the page knows it, and otherwise the word on the badge", () => {
  assert.equal(adminName("Sam Rivera"), "Sam Rivera");
  assert.equal(adminName(" Sam Rivera "), "Sam Rivera", "a name with stray spaces is still the name");
  for (const unknown of [undefined, null, "", "   "]) {
    assert.equal(adminName(unknown), "an admin");
    assert.equal(adminName(unknown, true), "An admin", "at the start of a sentence it takes a capital");
  }
  assert.equal(adminName("Sam Rivera", true), "Sam Rivera", "a name is not changed at the start of a sentence");
});

test("the sign-in pages say an admin, and a password set at install says where to change it", () => {
  assert.equal(FORGOT_PASSWORD_WORDS.needInvite, "Need an invite? Ask an admin.");
  assert.equal(FORGOT_PASSWORD_WORDS.environment, "Forgot it? The password is set where DataConnect was installed. Change it there.");
  for (const words of Object.values(FORGOT_PASSWORD_WORDS)) {
    if (typeof words === "string") assert.doesNotMatch(words, /whoever installed|person who manages|the operator/i);
  }
});
