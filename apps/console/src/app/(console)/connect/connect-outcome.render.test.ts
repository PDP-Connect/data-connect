// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ConnectView } from "./connect-page.tsx";
Object.assign(globalThis, { React });

for (const [state, words] of [["approved", "Example can read your data now"], ["refused", "You did not allow Example."], ["expired", "That request ran out."]] as const) {
  test(`returning with a ${state} request shows its outcome`, () => {
    const html = renderToStaticMarkup(React.createElement(ConnectView, { origin: "http://localhost", apps: [], appId: "claude-code", outcome: { state, name: "Example", address: null } }));
    assert.ok(html.includes(words), html);
    if (state !== "approved") {
      assert.match(html, /Start again/);
      assert.match(html, /href="\/connect\?app=claude-code"/);
    }
  });
}
test("a waiting request keeps the existing setup page", () => {
  const props = { origin: "http://localhost", apps: [], appId: "claude-code" };
  assert.equal(renderToStaticMarkup(React.createElement(ConnectView, { ...props, outcome: { state: "waiting", name: "Example", address: null } })), renderToStaticMarkup(React.createElement(ConnectView, props)));
});
