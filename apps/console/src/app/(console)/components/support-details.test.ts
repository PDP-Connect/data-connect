// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { DATACONNECT_PRODUCT_IDENTITY } from "@pdpp/brand-react/product-identity";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { CommandPaletteProvider } from "./command-palette.tsx";
import { ErrorPage } from "./error-frame.tsx";
import { SupportCopy } from "./support-copy.tsx";
import { buildSupportClipboard, safeDigest, supportRouteLabel } from "./support-details.ts";

const NOW = new Date("2026-12-01T10:00:00.000Z");

test("the clipboard holds only a code, a fixed page label, the version, the time and a checked digest", () => {
  const copied = JSON.parse(
    buildSupportClipboard({ kind: "load_failed", pathname: "/data-sources/acct-4821/records/9912", version: "1.2.3", digest: "1234567890", now: NOW })
  );
  assert.deepEqual(copied, { code: "load_failed", page: "Data sources", version: "1.2.3", time: NOW.toISOString(), digest: "1234567890" });
});

test("a digest that is not the shape of one is left out", () => {
  assert.equal(safeDigest("user@example.test"), null);
  assert.equal(safeDigest("Bearer abc"), null);
  assert.equal(safeDigest(undefined), null);
  assert.equal(safeDigest("a1b2c3d4e5f6"), "a1b2c3d4e5f6");
  assert.equal("digest" in JSON.parse(buildSupportClipboard({ kind: "load_failed", pathname: "/", digest: "not a digest", now: NOW })), false);
});

test("the page label comes from a fixed list, so an id or email in the path cannot reach it", () => {
  assert.equal(supportRouteLabel("/settings/anna@example.test"), "Settings");
  assert.equal(supportRouteLabel("/somewhere/else/1234"), "Other page");
  assert.equal(supportRouteLabel("/"), "Home");
});

test("an error whose message holds a token, an email and a file path copies none of them", async (t) => {
  const { window } = new JSDOM("<div id='root'></div>", { url: "http://localhost/data-sources/anna@example.test" });
  const globals = { Element: window.Element, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true, MutationObserver: window.MutationObserver, Node: window.Node, React, document: window.document, self: window, window };
  Object.assign(globalThis, globals);
  const copies: string[] = [];
  const realNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { clipboard: { writeText: async (value: string) => { copies.push(value); } } }, configurable: true });
  t.mock.method(console, "error", () => {});
  const root = createRoot(window.document.getElementById("root")!);
  t.after(async () => {
    await act(() => root.unmount());
    window.close();
    if (realNavigator) Object.defineProperty(globalThis, "navigator", realNavigator);
    for (const name of Object.keys(globals)) Reflect.deleteProperty(globalThis, name);
  });
  const error = Object.assign(new Error("Bearer fake-token-0000 failed for anna@example.test reading /home/anna/records/secret.db"), { digest: "9876543210" });
  await act(() => root.render(createElement(CommandPaletteProvider, { children: createElement(ErrorPage, { error, onRetry: () => {}, pageName: "Data sources" }) })));
  const button = [...window.document.querySelectorAll("button")].find((b) => b.textContent === "Copy details for support");
  assert.ok(button);
  await act(async () => { button.dispatchEvent(new window.MouseEvent("click", { bubbles: true })); });
  assert.equal(copies.length, 1);
  const copied = copies[0] ?? "";
  for (const leaked of ["fake-token", "Bearer", "anna", "example.test", "/home", "secret.db", "records"]) {
    assert.ok(!copied.includes(leaked), `copied text must not contain ${leaked}: ${copied}`);
  }
  assert.equal(JSON.parse(copied).digest, "9876543210");
});

/** The shared button on a page of its own, with this navigator and the clock fixed at NOW. */
async function mount(t: import("node:test").TestContext, url: string, navigatorValue: object, element: () => React.ReactElement) {
  const { window } = new JSDOM("<div id='root'></div>", { url });
  const globals = { Element: window.Element, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true, MutationObserver: window.MutationObserver, Node: window.Node, React, document: window.document, self: window, window };
  Object.assign(globalThis, globals);
  const realNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: navigatorValue, configurable: true });
  t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const root = createRoot(window.document.getElementById("root")!);
  t.after(async () => {
    await act(() => root.unmount());
    window.close();
    if (realNavigator) Object.defineProperty(globalThis, "navigator", realNavigator);
    for (const name of Object.keys(globals)) Reflect.deleteProperty(globalThis, name);
  });
  await act(() => root.render(element()));
  const button = () => [...window.document.querySelectorAll("button")].find((b) => b.textContent === "Copy details for support" || b.textContent === "Copied")!;
  return {
    button,
    field: () => window.document.querySelector("textarea"),
    press: () => act(async () => { button().dispatchEvent(new window.MouseEvent("click", { bubbles: true })); }),
    status: () => window.document.querySelector('[data-testid="support-copy-status"]')?.textContent ?? "",
    window,
  };
}

const HOSTILE = Object.assign(new Error("Bearer fake-token-0000 failed for fixture@example.test reading /example/records/secret.db"), { digest: "9876543210" });
const errorPage = () => createElement(CommandPaletteProvider, { children: createElement(ErrorPage, { error: HOSTILE, onRetry: () => {}, pageName: "Data sources" }) });

function assertNoLeak(text: string) {
  for (const leaked of ["fake-token", "Bearer", "fixture", "example.test", "/example", "secret.db", "records"]) {
    assert.ok(!text.includes(leaked), `support text must not contain ${leaked}: ${text}`);
  }
}

test("with no clipboard the error page shows the report it built in a labelled, read-only field", async (t) => {
  const ui = await mount(t, "http://localhost/data-sources/fixture@example.test", {}, errorPage);
  assert.equal(ui.field(), null, "the report stays hidden until a copy fails");
  await ui.press();
  const field = ui.field();
  assert.ok(field);
  const expected = buildSupportClipboard({ kind: "load_failed", pathname: "/data-sources/fixture@example.test", version: DATACONNECT_PRODUCT_IDENTITY.version, digest: "9876543210", now: NOW });
  assert.equal(field.value, expected);
  assert.equal(field.readOnly, true);
  assert.equal(field.labels?.[0]?.textContent, "Details for support");
  assert.equal(ui.status(), "Clipboard unavailable. Copy the text by hand.");
  assert.equal(ui.button().textContent, "Copy details for support");
  assertNoLeak(field.value);
  assertNoLeak(ui.status());
  // The keyboard reaches it and focus selects the whole report.
  field.focus();
  assert.equal(ui.window.document.activeElement, field);
  assert.equal(field.selectionStart, 0);
  assert.equal(field.selectionEnd, expected.length);
});

test("a refused write shows exactly the text it tried to copy, and a copy that works clears it", async (t) => {
  const attempts: string[] = [];
  let refuse = true;
  const ui = await mount(t, "http://localhost/data-sources/fixture@example.test",
    { clipboard: { writeText: async (value: string) => { attempts.push(value); if (refuse) throw new Error("NotAllowedError"); } } }, errorPage);
  await ui.press();
  assert.equal(attempts.length, 1);
  assert.equal(ui.field()?.value, attempts[0], "byte for byte the attempted report");
  assert.equal(ui.status(), "Couldn’t copy to the clipboard. Copy the text by hand.");
  assert.equal(ui.window.document.querySelector('[data-testid="support-copy-status"]')?.getAttribute("role"), "status");
  assertNoLeak(attempts[0] ?? "");

  refuse = false;
  await ui.press();
  assert.equal(attempts.length, 2);
  assert.equal(ui.button().textContent, "Copied");
  assert.equal(ui.field(), null, "a copy that works takes the fallback away");
  assert.equal(ui.status(), "");
  assertNoLeak(attempts[1] ?? "");
});

test("the technical-details button falls back the same way", async (t) => {
  const ui = await mount(t, "http://localhost/settings/troubleshooting", {}, () => createElement(SupportCopy, { kind: "technical_details" }));
  await ui.press();
  const field = ui.field();
  assert.ok(field);
  assert.equal(field.value, buildSupportClipboard({ kind: "technical_details", pathname: "/settings/troubleshooting", version: DATACONNECT_PRODUCT_IDENTITY.version, now: NOW }));
  assert.equal(JSON.parse(field.value).page, "Troubleshooting");
  assert.equal(field.labels?.[0]?.textContent, "Details for support");
});
