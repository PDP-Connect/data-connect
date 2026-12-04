// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { CommandPaletteProvider } from "./components/command-palette.tsx";
import { ErrorPage } from "./components/error-frame.tsx";
import { createReadErrorBoundary } from "./components/read-error-boundary.tsx";
import { isAuthFailure } from "./lib/auth-failure.ts";
import SettingsError from "./settings/error.tsx";

function rig(t: test.TestContext, url = "http://localhost/data-sources/abc") {
  const { window } = new JSDOM("<div id='root'></div>", { url });
  const globals = {
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
    MutationObserver: window.MutationObserver,
    Node: window.Node,
    React,
    document: window.document,
    self: window,
    window,
  };
  Object.assign(globalThis, globals);
  t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const root = createRoot(window.document.getElementById("root")!);
  t.after(async () => {
    await act(() => root.unmount());
    window.close();
    for (const name of Object.keys(globals)) Reflect.deleteProperty(globalThis, name);
  });
  return { root, window };
}

const signedOut = () => Object.assign(new Error("owner session needed"), { code: "owner_session_required" });
const generic = () => new Error("Read failed");
const text = (window: { document: Document }) => window.document.body.textContent ?? "";

test("an auth failure is recognised by code or status, never by message text", () => {
  assert.equal(isAuthFailure(signedOut()), true);
  assert.equal(isAuthFailure(Object.assign(new Error("x"), { status: 401 })), true);
  assert.equal(isAuthFailure(new Error("owner_session_required 401 unauthorized")), false);
  assert.equal(isAuthFailure(null), false);
});

test("an expired session on a server read shows Sign in again at once, with no Try again and no quiet retry", async (t) => {
  const { root, window } = rig(t);
  const Boundary = createReadErrorBoundary("Data sources", { loading: createElement("p", null, "loading") });
  const retry = t.mock.fn();
  await act(() => root.render(createElement(CommandPaletteProvider, { children: createElement(Boundary, { error: signedOut(), retry }) })));
  const links = [...window.document.querySelectorAll("a")];
  const signIn = links.find((a) => a.textContent === "Sign in again");
  assert.ok(signIn, "Sign in again is offered");
  assert.equal(signIn.getAttribute("href"), "/owner/login?return_to=%2Fdata-sources%2Fabc");
  assert.match(text(window), /You were signed out\./);
  assert.doesNotMatch(text(window), /Try again|loading/);
  await act(() => t.mock.timers.tick(60_000));
  assert.equal(retry.mock.callCount(), 0, "no retry loop");
});

test("an expired session during a retry ends at the same sign-in action", async (t) => {
  const { root, window } = rig(t);
  const Boundary = createReadErrorBoundary("Data sources", { loading: createElement("p", null, "loading") });
  const render = (error: Error, key: number) =>
    root.render(createElement(CommandPaletteProvider, { children: createElement(Boundary, { error, key, retry: () => render(signedOut(), key + 1) }) }));
  await act(() => render(generic(), 0));
  await act(() => t.mock.timers.tick(300)); // the quiet retry runs and the retried read now finds the session gone
  await act(() => t.mock.timers.tick(600));
  assert.ok([...window.document.querySelectorAll("a")].some((a) => a.textContent === "Sign in again"));
  assert.doesNotMatch(text(window), /Try again/);
});

test("a failure that is not an auth failure keeps Try again", async (t) => {
  const { root, window } = rig(t);
  await act(() => root.render(createElement(CommandPaletteProvider, { children: createElement(ErrorPage, { error: generic(), onRetry: () => {}, pageName: "Apps" }) })));
  assert.match(text(window), /Try again/);
  assert.doesNotMatch(text(window), /Sign in again|signed out/);
});

test("the Settings boundary also shows Sign in again for an expired session", async (t) => {
  const { root, window } = rig(t, "http://localhost/settings");
  await act(() => root.render(createElement(CommandPaletteProvider, { children: createElement(SettingsError, { error: signedOut(), retry: () => {} }) })));
  const signIn = [...window.document.querySelectorAll("a")].find((a) => a.textContent === "Sign in again");
  assert.ok(signIn);
  assert.equal(signIn.getAttribute("href"), "/owner/login?return_to=%2F"); // /settings is not a return route, so it collapses to Home like every sign-in redirect
});

test("Server checks is hidden when the desktop marker arrives after the first paint", async (t) => {
  const { root, window } = rig(t);
  await act(() => root.render(createElement(CommandPaletteProvider, { children: createElement(ErrorPage, { error: generic(), onRetry: () => {}, pageName: "Apps" }) })));
  assert.match(text(window), /Server checks/, "in a browser the link shows");
  (window as unknown as { __PDPP_DESKTOP_WEBVIEW__?: boolean }).__PDPP_DESKTOP_WEBVIEW__ = true;
  await act(() => { window.dispatchEvent(new window.Event("load")); });
  assert.doesNotMatch(text(window), /Server checks/, "the late marker hides it");
});
