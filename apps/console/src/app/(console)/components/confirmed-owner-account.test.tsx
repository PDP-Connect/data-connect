// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { WithConfirmedOwnerAccount } from "./confirmed-owner-account.tsx";
import { ConfirmedOwnerAccountContext, OwnerAccountGate, OwnerAccountProvider, OwnerAccountScopeBoundary } from "./shell-account.tsx";

const gated = (
  <OwnerAccountProvider>
    <OwnerAccountGate onRetry={() => undefined}>
      <h1>Page content</h1>
    </OwnerAccountGate>
  </OwnerAccountProvider>
);

test("with no confirmed account the gate holds the page back", () => {
  const html = renderToStaticMarkup(gated);
  assert.match(html, /Checking your session/);
  assert.doesNotMatch(html, /Page content/);
});

test("a confirmed account with the expected scope lets the page draw", () => {
  const html = renderToStaticMarkup(<WithConfirmedOwnerAccount>{gated}</WithConfirmedOwnerAccount>);
  assert.match(html, /Page content/);
  assert.doesNotMatch(html, /Checking your session/);
});

test("a confirmed account from another scope keeps the gate closed", () => {
  const html = renderToStaticMarkup(
    <OwnerAccountScopeBoundary scope={{ kind: "open", preferencesScope: "other-scope" }}>
      <ConfirmedOwnerAccountContext.Provider value={{ name: null, csrfToken: null, preferencesScope: "test-scope" }}>
        {gated}
      </ConfirmedOwnerAccountContext.Provider>
    </OwnerAccountScopeBoundary>,
  );
  assert.doesNotMatch(html, /Page content/);
});
