// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import * as navigation from "next/navigation";
import { flowPreview, previewFacts, previewStatus, previewStates } from "../../../connect/flow-preview.ts";
import { bannedCopyProblems } from "../../../sources/add/banned-copy.ts";
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost/" });
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "Element", "Node", "Text", "Event", "MouseEvent", "MutationObserver", "getComputedStyle"] as const) Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] });
Object.assign(globalThis, { React, self: dom.window, IS_REACT_ACT_ENVIRONMENT: true, requestAnimationFrame: (fn: FrameRequestCallback) => setTimeout(() => fn(0), 0), cancelAnimationFrame: clearTimeout });
dom.window.matchMedia = (media: string) => ({ media, matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }) as unknown as MediaQueryList;
mock.module("server-only", { namedExports: {} });
const visited: string[] = [];
const router = { refresh() {}, replace(href: string) { visited.push(href); } };
mock.module("next/navigation", { namedExports: { ...navigation, useRouter: () => router } });
mock.module("../../../components/recordroom-shell-with-palette.tsx", { namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("main", { "data-testid": "normal-frame" }, children) } });
let root: import("react-dom/client").Root;
let ResolvedSurface: typeof import("./stream-viewer.tsx").ResolvedSurface;
let StreamSurface: typeof import("./stream-viewer.tsx").StreamSurface;
let SignInPreview: typeof import("./sign-in-preview.tsx").SignInPreview;
let LaunchPresentation: typeof import("../../../connect/browser-session/[connectorId]/launch/launch-panel.tsx").LaunchPresentation;
let FirstSyncBody: typeof import("../../../connect/status/[connectionId]/first-sync-body.tsx").FirstSyncBody;
let firstSyncOutcome: typeof import("../../../connect/status/[connectionId]/first-sync-outcome.ts").firstSyncOutcome;
test.before(async () => {
  const { createRoot } = await import("react-dom/client");
  ({ ResolvedSurface, StreamSurface } = await import("./stream-viewer.tsx"));
  ({ SignInPreview } = await import("./sign-in-preview.tsx"));
  ({ LaunchPresentation } = await import("../../../connect/browser-session/[connectorId]/launch/launch-panel.tsx"));
  ({ FirstSyncBody } = await import("../../../connect/status/[connectionId]/first-sync-body.tsx"));
  ({ firstSyncOutcome } = await import("../../../connect/status/[connectionId]/first-sync-outcome.ts"));
  const host = dom.window.document.getElementById("root");
  assert.ok(host);
  root = createRoot(host);
});
async function render(view: React.ReactNode) { await React.act(async () => { root.render(view); }); }

test("practice draws the real full-screen dialog, controls and panel without a browser", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("practice attempted a network call"); };
  try {
    for (const state of previewStates.browser.filter(state => state.startsWith("browser-") || state === "stop-question")) {
      await render(React.createElement(SignInPreview, { key: state, state }));
      const dialog = dom.window.document.querySelector('[role="dialog"]');
      assert.ok(dialog, state);
      assert.match(dialog.className, /pdpp-stream-dialog/);
      assert.match(dialog.textContent ?? "", /Sample page, not a real sign-in/);
      assert.equal(dialog.querySelectorAll("canvas,video").length, 0);
      assert.ok(dialog.querySelector('button[aria-label="Stop signing in"]'));
      assert.deepEqual(bannedCopyProblems(dialog.innerHTML), [], state);
      const panel = dialog.querySelector('form[aria-label="Finish signing in"]');
      // Round 8: a lost browser replaces the instruction panel with its own card.
      if (state === "browser-trouble") { assert.equal(panel, null); assert.match(dialog.textContent ?? "", /Try again/); continue; }
      if (state === "stop-question") assert.ok(dialog.querySelector('[role="alertdialog"]'));
      else {
        assert.match(panel?.querySelector("h1")?.textContent ?? "", /Step [12] of 2: /);
        assert.equal(dialog.querySelectorAll("h1").length, 1);
        if (state === "browser-code") assert.ok(panel?.querySelector('input[autocomplete="one-time-code"]'));
        if (state === "browser-step") assert.match(panel?.textContent ?? "", /I.ve signed in/);
        if (state === "browser-code-rejected") assert.match(panel?.querySelector('[role="alert"]')?.textContent ?? "", /did not accept that code/);
      }
    }
  } finally { globalThis.fetch = originalFetch; await render(null); }
});

// Row 20: a page lost before the overlay opens (card-error) keeps the
// full-screen frame with Stop, like browser-trouble inside the overlay,
// instead of dropping to the ordinary page.
test("a lost page before opening keeps the full-screen frame and Stop", async () => {
  for (const state of ["card-error", "browser-trouble"]) {
    await render(React.createElement(SignInPreview, { key: state, state }));
    const dialog = dom.window.document.querySelector('[role="dialog"]');
    assert.ok(dialog, state);
    assert.match(dialog.className, /pdpp-stream-dialog/);
    assert.ok(dialog.querySelector('button[aria-label="Stop signing in"]'), state);
    assert.match(dialog.textContent ?? "", /Try again/, state);
    assert.match(dialog.textContent ?? "", /Couldn’t reach the browser\./, state);
  }
  await render(null);
});

test("a lost browser hides both short sign-in instructions and guides", async () => {
  for (const message of ["Open the source on your phone.", "Open the source on your phone. Then come back here."]) {
    await render(React.createElement(StreamSurface, { key: message, connector: flowPreview.connector,
      interactionId: "lost-step", interactionKind: "manual_action", interactionMessage: message,
      interactionRequiresResponse: true, pollForResolution: false, previewState: "browser-trouble", runId: "practice-run" }));
    const dialog = dom.window.document.querySelector('[role="dialog"]');
    assert.ok(dialog);
    assert.match(dialog.textContent ?? "", /Try again/);
    assert.doesNotMatch(dialog.textContent ?? "", /Open the source on your phone|Then come back here/);
    assert.equal(dialog.querySelector('form[aria-label="Finish signing in"]'), null);
  }
  await render(null);
});

test("the button that ends a step follows the step’s kind, not the service", async () => {
  const cases = [
    { kind: "manual_action", message: "Finish signing in to Northwind in the page above.", step: /Step 1 of 2: Sign in/, button: "I’ve signed in" },
    { kind: "manual_action", message: "Enter the 6-digit code Northwind sent to your phone, in the page above.", step: /Step 2 of 2: Enter the security code/, button: "I’ve entered the code" },
    { kind: "otp", message: "Enter the 6-digit code Northwind sent to your phone.", step: /Step 2 of 2: Enter the security code/, button: "Continue" },
  ];
  for (const { kind, message, step, button } of cases) {
    await render(React.createElement(StreamSurface, { connector: flowPreview.connector, interactionId: "sample-step", interactionKind: kind, interactionMessage: message, interactionRequiresResponse: true, pollForResolution: false, previewState: kind === "otp" ? "browser-code" : "browser-step", runId: "practice-run" }));
    const panel = dom.window.document.querySelector('form[aria-label="Finish signing in"]');
    assert.ok(panel, `${kind}: the panel is drawn`);
    assert.match(panel.textContent ?? "", step, `${kind}: ${message}`);
    const submit = panel.querySelector('button[type="submit"]');
    assert.equal(submit?.textContent, button, `${kind}: ${message}`);
  }
  await render(null);
});

test("a browser guide renders separate paragraphs and leaves the done button available when folded", async () => {
  const instructions = ["Open the source on your phone.", "Type the code from the page.", "Come back here."];
  await render(React.createElement(StreamSurface, { connector: flowPreview.connector, interactionId: "guide-step",
    interactionKind: "manual_action", interactionMessage: instructions.join(" "), interactionRequiresResponse: true,
    pollForResolution: false, previewState: "browser-step", runId: "practice-run" }));
  const panel = dom.window.document.querySelector('form[aria-label="Finish signing in"]');
  assert.ok(panel);
  assert.deepEqual([...panel.querySelectorAll("p")].map((paragraph) => paragraph.textContent), instructions);
  assert.doesNotMatch(panel.textContent ?? "", /Enter the security code/);
  await React.act(async () => panel.querySelector<HTMLButtonElement>('button[aria-label="Hide steps"]')?.click());
  assert.ok(panel.querySelector('button[aria-label="Show steps"]'));
  assert.equal(panel.querySelector('button[type="submit"]')?.textContent, "I’ve done this");
  assert.doesNotMatch(panel.textContent ?? "", /Type the code from the page/);
  await render(null);
});

test("the shared heading counts sign-in steps only before confirmation and copying", async () => {
  const views = [
    React.createElement(LaunchPresentation, { connectorId: "northwind", displayName: "Northwind", onRetry() {}, state: { starting: true, networkLost: false, error: null } }),
    ...["card", "opening", "needs-details", "approve"].map(state => React.createElement(SignInPreview, { key: state, state })),
  ];
  for (const view of views) {
    await render(view);
    const header = dom.window.document.querySelector("header");
    assert.ok(header);
    assert.ok(header.querySelector("h1"));
    assert.match(header.innerHTML, /<\/h1>[\s\S]*Step [12] of 2/);
  }
  await render(React.createElement(SignInPreview, { state: "signed-in" }));
  const signedIn = dom.window.document.querySelector("header");
  assert.equal(signedIn?.querySelector("h1")?.textContent, "You’re signed in to Northwind.");
  assert.doesNotMatch(signedIn?.textContent ?? "", /Step [12] of 2/);
  await render(React.createElement(FirstSyncBody, { connectionId: flowPreview.connectionId, connectorId: "northwind", name: "Northwind", outcome: firstSyncOutcome(previewStatus("copying"), "Northwind", previewFacts("copying")), resumeAction: () => undefined }));
  const copying = dom.window.document.querySelector("header");
  assert.equal(copying?.querySelector("h1")?.textContent, "Syncing Northwind");
  assert.ok(!copying?.textContent?.includes("Step "));
  await render(React.createElement(SignInPreview, { state: "needs-details" }));
  assert.ok(dom.window.document.querySelector('[data-testid="normal-frame"] form input[type="password"]'));
  assert.equal(dom.window.document.querySelectorAll("h1,h2").length, 1);
  assert.match(dom.window.document.body.textContent ?? "", /for this sign-in only. It does not keep them/);
  await render(null);
});

test("copying has no live counts and uses the same moving mark as opening", async () => {
  for (const state of ["copying"]) {
    await render(React.createElement(FirstSyncBody, { connectionId: flowPreview.connectionId, connectorId: "northwind", name: "Northwind", outcome: firstSyncOutcome(previewStatus(state), "Northwind", previewFacts(state)), resumeAction() {} }));
    assert.doesNotMatch(dom.window.document.body.textContent ?? "", /So far|See what has arrived/);
    assert.ok(dom.window.document.querySelector('[role="status"] .animate-spin'));
  }
  await render(null);
});

test("all page practice states use honest copy and the plain card has its fallback", async () => {
  for (const state of previewStates.browser.filter(state => !state.startsWith("browser-") && state !== "stop-question")) {
    await render(React.createElement(SignInPreview, { key: state, state }));
    assert.deepEqual(bannedCopyProblems(dom.window.document.body.innerHTML), [], state);
    if (state === "card-plain") assert.match(dom.window.document.body.textContent ?? "", /This is Northwind’s own sign-in page/);
    if (state === "approve") assert.match(dom.window.document.body.textContent ?? "", /Northwind app on your phone/);
    if (state === "needs-details-rejected") assert.match(dom.window.document.querySelector('[role="alert"]')?.textContent ?? "", /did not accept those sign-in details/);
  }
  await render(React.createElement(SignInPreview, { key: "step", state: "browser-step" }));
  let dialog = dom.window.document.querySelector('[role="dialog"]');
  const hide = dialog?.querySelector('button[aria-label="Hide steps"]');
  assert.ok(hide);
  await React.act(async () => { hide.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  dialog = dom.window.document.querySelector('[role="dialog"]');
  assert.equal(dialog?.querySelector("h1"), null);
  const show = dialog?.querySelector('button[aria-label="Show steps"]');
  assert.ok(show);
  await React.act(async () => { show.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  assert.ok(dialog?.querySelector("h1"));
  await render(null);
});

test("the real signed-in page continues after two seconds or immediately on Continue", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  visited.length = 0;
  const href = "/connect/status/sample-account?run_id=sample-copy";
  await render(React.createElement(ResolvedSurface, { connector: flowPreview.connector, runId: flowPreview.runId, statusHref: href }));
  await React.act(async () => { t.mock.timers.tick(1999); });
  assert.deepEqual(visited, []);
  await React.act(async () => { t.mock.timers.tick(1); });
  assert.deepEqual(visited, [href]);
  await render(null);
  visited.length = 0;
  await render(React.createElement(ResolvedSurface, { connector: flowPreview.connector, runId: flowPreview.runId, statusHref: href }));
  const button = Array.from(dom.window.document.querySelectorAll("button")).find(node => node.textContent === "Continue");
  assert.ok(button);
  await React.act(async () => { button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  assert.deepEqual(visited, [href]);
  await render(null);
  visited.length = 0;
  await render(React.createElement(ResolvedSurface, { connector: flowPreview.connector, preview: true, runId: flowPreview.runId, statusHref: href }));
  await React.act(async () => { t.mock.timers.tick(5000); });
  assert.deepEqual(visited, []);
  await render(null);
});

test("finished pages keep the shared heading wrapper, button gaps and missing-row indent", async () => {
  for (const state of ["connected-missing-some", "stopped"]) {
    await render(React.createElement(FirstSyncBody, { connectionId: flowPreview.connectionId, connectorId: "northwind", name: "Northwind", outcome: firstSyncOutcome(previewStatus(state), "Northwind", previewFacts(state)), resumeAction() {} }));
    const header = dom.window.document.querySelector("header");
    assert.ok(header);
    assert.ok(header.querySelector("h1"));
    assert.doesNotMatch(header.textContent ?? "", /Step /);
    if (state === "connected-missing-some") {
      const groups = Array.from(dom.window.document.querySelectorAll(".rr-g-group"));
      assert.deepEqual(groups.map(node => node.querySelector(".rr-g-group__label")?.textContent), ["Copied", "Still missing", "Not included"]);
      assert.ok(groups[1]?.querySelector(".rr-g-row")?.textContent?.includes("Returns"));
      const text = dom.window.document.body.textContent ?? "";
      assert.equal(text.includes("Not copied"), false);
      assert.equal(text.includes("will try again"), false);
    } else {
      const start = Array.from(dom.window.document.querySelectorAll("a, button")).find(node => node.textContent === "Start again");
      assert.ok(start);
      const buttons = start.closest(".rr-g-buttons");
      assert.ok(buttons);
      assert.ok(buttons.classList.contains("rr-g-buttons"));
    }
  }
  await render(null);
});

test.after(async () => { await React.act(async () => root.unmount()); dom.window.close(); });

// Phone walk: the sign-in helper can be moved between the bottom and the top (from More), folds to one row that keeps
// Done, and its text can scroll.
test("the sign-in helper moves from More, and folds to one row that keeps Done", async () => {
  await render(React.createElement(SignInPreview, { key: "browser-step-move", state: "browser-step" }));
  const zone = () => Array.from(dom.window.document.querySelectorAll('[data-slot="interaction"]')).at(0);
  assert.equal(zone()?.getAttribute("data-position"), "bottom");
  const click = async (button: Element | undefined, label: string) => {
    assert.ok(button, label);
    await React.act(async () => { button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  };
  const byLabel = (label: string) => Array.from(dom.window.document.querySelectorAll("button")).find(node => node.getAttribute("aria-label")?.includes(label));
  assert.ok(!Array.from(zone()?.querySelectorAll("button") ?? []).some(node => node.textContent?.includes("Move to")), "no Move button on the card");
  await click(byLabel("More"), "More");
  await click(byLabel("Move the sign-in card to the top"), "move to top");
  assert.equal(zone()?.getAttribute("data-position"), "top");
  await click(byLabel("Hide steps"), "Hide steps");
  assert.equal(zone()?.getAttribute("data-collapsed"), "true");
  assert.equal(zone()?.getAttribute("data-position"), "top", "position is kept while folded");
  const buttons = Array.from(zone()?.querySelectorAll("button") ?? []);
  assert.ok(buttons.some(node => node.textContent?.trim() === "I’ve signed in"), "The button stays visible when folded");
  assert.ok(zone()?.textContent?.includes("Step 1 of 2"), "the step line stays visible when folded");
  await click(byLabel("More"), "More");
  await click(byLabel("Move the sign-in card to the bottom"), "move to bottom");
  assert.equal(zone()?.getAttribute("data-position"), "bottom");
  await render(null);
});

test("the helper’s text area scrolls instead of growing past the screen, and the hidden form is a small pill", async () => {
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("./stream.css", import.meta.url), "utf8");
  assert.match(css, /\[data-slot="interaction"\]\s*\.pdpp-stream-toast-bubble\s*\{[^}]*max-block-size:[^;]*;[^}]*overflow-y:\s*auto/);
  // In flow below the page (row 18), not an absolute overlay; at the top the
  // surface is ordered below it, and folded it is a small pill at the edge.
  assert.match(css, /\[data-slot="interaction"\]\s*\{[^}]*position:\s*relative;[^}]*flex:\s*0 0 auto;/);
  assert.match(css, /data-position="top"[^}]*> \.pdpp-stream-surface\s*\{\s*order:\s*1;/);
  assert.match(css, /\[data-slot="interaction"\]\[data-collapsed="true"\]\s*\{[^}]*align-self:\s*flex-start/);
});
