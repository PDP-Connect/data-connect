// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { CommandPaletteProvider } from "./command-palette.tsx";
import { ErrorPage } from "./error-frame.tsx";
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
