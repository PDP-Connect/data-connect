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

const signedAnswer = { object: "owner_account", name: "Maya", csrfToken: "csrf-token", preferencesScope: "scope-maya" };
const withAnswer = (answer: unknown, scope: { kind: "open" | "signed"; preferencesScope: string } | null) => renderToStaticMarkup(
  <OwnerAccountScopeBoundary answer={answer} scope={scope}>{gated}</OwnerAccountScopeBoundary>,
);

test("the server's own read of a signed-in owner draws the page without waiting on the browser", () => {
  const html = withAnswer(signedAnswer, { kind: "signed", preferencesScope: "scope-maya" });
  assert.match(html, /Page content/);
  assert.doesNotMatch(html, /Checking your session/);
});

test("no server answer, an answer that is not an account, or one from another scope keeps the gate closed", () => {
  const scope = { kind: "signed", preferencesScope: "scope-maya" } as const;
  for (const html of [
    withAnswer(null, scope),
    withAnswer({ object: "something_else" }, scope),
    withAnswer({ ...signedAnswer, preferencesScope: "scope-other" }, scope),
    withAnswer({ object: "owner_account", name: null, csrfToken: null, preferencesScope: "scope-maya" }, scope),
    withAnswer(signedAnswer, null),
  ]) {
    assert.match(html, /Checking your session/);
    assert.doesNotMatch(html, /Page content/);
  }
});
