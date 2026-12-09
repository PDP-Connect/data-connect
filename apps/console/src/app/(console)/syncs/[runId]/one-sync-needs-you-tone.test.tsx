// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

(globalThis as typeof globalThis & { React: typeof React }).React = React;
mock.module("server-only", { namedExports: {} });
import * as navigation from "next/navigation";
mock.module("next/navigation", { namedExports: { ...navigation, useRouter: () => ({ refresh() {}, replace() {} }) } });

// Round 7 (F37): the run page said "Needs you to finish signing in." in red where the source page says
// "Venmo is waiting for a security code." in the attention tone, for one state.
test("a run that needs the person says what the source page says, in the same tone", async () => {
  const { OneSyncView } = await import("./one-sync-view.tsx");
  const { oneSyncPractice } = await import("./one-sync-model.ts");
  const base = oneSyncPractice("needs-you", Date.now())!;
  const model = {
    ...base,
    currentSource: { id: base.connection, name: base.name, connector: base.connector, lastRunId: base.id, currentAnswer: { row: 8, tone: "attention", words: "Needs a code", action: null, needsYou: true, problem: true, sentence: { slot: null, text: "Venmo is waiting for a security code. Enter it to continue." } } },
  } as unknown as Parameters<typeof OneSyncView>[0]["model"];
  const html = renderToStaticMarkup(React.createElement(OneSyncView, { language: "en-US", model, offset: 0, practice: true }));
  const { window } = new JSDOM(html);
  const mark = window.document.querySelector('[data-testid="sync-state"] [data-tone]');
  window.close();
  assert.equal(mark?.getAttribute("data-tone"), "attention");
  assert.match(mark?.textContent ?? "", /(^|\. )Venmo is waiting for a security code\.$/, "the source page's own words end the sentence");
  assert.doesNotMatch(html, /Needs you to finish signing in/);
});

test("a finished sync does not offer the source's current retry", async () => {
  const { OneSyncView } = await import("./one-sync-view.tsx");
  const { oneSyncPractice } = await import("./one-sync-model.ts");
  const base = oneSyncPractice("needs-you", Date.now())!;
  const model = { ...base, outcome: "finished", retryHref: "/data-sources/venmo", currentSource: { currentAnswer: { action: { kind: "sync_now", label: "Try again" } } } } as unknown as Parameters<typeof OneSyncView>[0]["model"];
  const html = renderToStaticMarkup(React.createElement(OneSyncView, { language: "en-US", model, offset: 0, practice: true }));
  assert.doesNotMatch(html, /Try again/);
});

test("a finished sync uses its own recorded gap, not a newer run's sign-in sentence", async () => {
  const { OneSyncView } = await import("./one-sync-view.tsx");
  const { oneSyncPractice } = await import("./one-sync-model.ts");
  const base = oneSyncPractice("finished");
  const model: Parameters<typeof OneSyncView>[0]["model"] = {
    ...base, knownGaps: [{ kind: "detail_gap", reason: "fixture_needs_sign_in", stream: "messages",
      recovery_hint: { action: "refresh_credentials", retryable: false } }],
    currentSource: { id: "fixture-source", name: base.name, connector: base.connector, lastRunId: "newer-sync",
      currentState: "Now: The newer sync is waiting for a security code.",
      currentAnswer: { row: 8, tone: "attention", words: "Needs a code", needsYou: true, problem: true,
        sentence: { slot: null, text: "The newer sync is waiting for a security code." },
        action: { kind: "sync_now", label: "Try again", filled: true } } },
  };
  const html = renderToStaticMarkup(React.createElement(OneSyncView, { language: "en-US", model, offset: 0, practice: true }));
  const { window } = new JSDOM(html);
  try {
    const state = window.document.querySelector("[data-testid=sync-state]");
    assert.match(state?.textContent ?? "", /Needs you\./);
    assert.doesNotMatch(html, /The newer sync is waiting|Try again/);
    assert.match(html, /asked for a new sign-in/);
  } finally {
    window.close();
  }
});

test("an unexpected sign-in page offers no credential fields or dead browser link", async () => {
  const { OneSyncView } = await import("./one-sync-view.tsx");
  const { oneSyncPractice } = await import("./one-sync-model.ts");
  const model: Parameters<typeof OneSyncView>[0]["model"] = {
    ...oneSyncPractice("failed"),
    connector: "https://registry.pdpp.dev/connectors/usaa", name: "USAA",
    evidence: { reason: "sign_in_page_unexpected" }, viewerIsRunOwner: true,
    assistance: { attachments: [], id: "synthetic-prompt", isLegacyInteraction: false,
      fields: [{ format: "text", label: "Member ID", name: "memberId", required: true }],
      kind: "credentials", message: "Sign in again", ownerAction: "provide_value",
      progressPosture: "blocked", responseContract: "response_required", timeoutLabel: null },
    updateSignInHref: "/connect/browser-session/usaa?connectionId=fixture",
  };
  const html = renderToStaticMarkup(React.createElement(OneSyncView, { language: "en-US", model, offset: 0, practice: true }));
  const { window } = new JSDOM(html);
  const state = window.document.querySelector("[data-testid=sync-state]")!;
  assert.ok(state.textContent?.includes("The last sync couldn't finish. Your records are kept."));
  assert.ok(state.textContent?.includes("USAA showed a page DataConnect didn't expect, so it never got to sign in. Your saved sign-in was not tried."));
  assert.ok(state.textContent?.includes("There is no visible browser to continue this sync."));
  assert.ok(state.textContent?.includes("Changed your USAA password? Update sign-in"));
  assert.equal(state.querySelector("input"), null);
  assert.ok(!state.textContent?.includes("Open USAA to continue"));
  window.close();

  const declined = renderToStaticMarkup(React.createElement(OneSyncView, {
    language: "en-US", model: { ...model, evidence: { reason: "invalid_credentials" } }, offset: 0, practice: true,
  }));
  // React escapes the apostrophe in SSR markup; assert the text the person reads.
  const declinedWindow = new JSDOM(declined).window;
  try {
    const declinedState = declinedWindow.document.querySelector("[data-testid=sync-state]");
    assert.ok(declinedState?.textContent?.includes("USAA didn't accept the sign-in."));
    assert.ok(declinedState?.querySelector("input"));
  } finally {
    declinedWindow.close();
  }

  const neutral = renderToStaticMarkup(React.createElement(OneSyncView, {
    language: "en-US", model: { ...model, viewerIsRunOwner: false }, offset: 0, practice: true,
  }));
  assert.doesNotMatch(neutral, /Update sign-in/u);
});

test("the run page groups record counts in the reader's language", async () => {
  const { OneSyncView } = await import("./one-sync-view.tsx");
  const { oneSyncPractice } = await import("./one-sync-model.ts");
  const model = { ...oneSyncPractice("finished"), total: 12_900, kinds: [{ kind: "messages", count: 12_900 }] };
  const html = renderToStaticMarkup(React.createElement(OneSyncView, { language: "de-DE", model, offset: 0, practice: true }));
  assert.match(html, /copied 12\.900 records/u);
});
