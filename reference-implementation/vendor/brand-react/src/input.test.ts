// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IcInput } from "./input.tsx";

// The sign-in and invite fields sit inside a field that already styles its native input. `unstyled` must add
// nothing to the markup, so moving them from a bare <input> to IcInput changes no rendered attribute.
const SIGN_IN_FIELDS = [
  { autoComplete: "current-password", id: "owner-current-password", required: true, type: "password", value: "", onChange: () => {} },
  { autoComplete: "current-password", id: "recovery-password", required: true, type: "password", value: "", onChange: () => {} },
  { autoComplete: "off", defaultValue: "Sam", id: "invite-person-name", maxLength: 100, name: "invite-name", required: true },
];

test("an unstyled IcInput renders exactly the markup of a bare input", () => {
  for (const props of SIGN_IN_FIELDS) {
    assert.equal(
      renderToStaticMarkup(createElement(IcInput, { ...props, unstyled: true })),
      renderToStaticMarkup(createElement("input", props)),
    );
  }
});

test("an unstyled IcInput still passes a caller's class through, and the default adds the brand class", () => {
  assert.match(renderToStaticMarkup(createElement(IcInput, { className: "x", unstyled: true })), /class="x"/);
  assert.match(renderToStaticMarkup(createElement(IcInput, {})), /class="pdpp-input"/);
});
