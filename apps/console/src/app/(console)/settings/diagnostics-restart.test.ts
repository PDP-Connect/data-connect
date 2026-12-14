// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// A stopped background service: the desktop app offers Restart; elsewhere the page says what to do.
import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DiagnosticsContext, ErrorNotice, RecoveryContext, type Recover, ReachabilityFailure, toDisplayError } from "./diagnostics.tsx";
import { publicError } from "./reachability-errors.ts";

Object.assign(globalThis, { React });

const error = toDisplayError(new ReachabilityFailure(publicError("host_supervisor_unavailable")), "load");
const noop = () => {};
const recover = (onRestart?: () => void): Recover => ({ onRefresh: noop, onTryAgain: noop, onTryAnotherWay: noop, request: (async () => ({ ok: false })) as unknown as Recover["request"], ...(onRestart ? { onRestart } : {}) });

test("desktop: a stopped background service offers Restart DataConnect and no quit-and-reopen sentence", () => {
  const html = renderToStaticMarkup(createElement(RecoveryContext.Provider, { value: recover(noop) }, createElement(ErrorNotice, { error })));
  assert.match(html, />Restart DataConnect</);
  assert.doesNotMatch(html, /Quit and reopen/);
});

test("anywhere else: no restart button, and the sentence says what to do", () => {
  const html = renderToStaticMarkup(createElement(RecoveryContext.Provider, { value: recover() }, createElement(ErrorNotice, { error })));
  assert.doesNotMatch(html, /Restart DataConnect/);
  assert.match(html, />DataConnect can’t check remote access right now\.</);
  assert.match(html, />Quit DataConnect and open it again\.</);
});

test("on a technical page the page's own support button is the only one", () => {
  const html = renderToStaticMarkup(createElement(DiagnosticsContext.Provider, { value: { appVersion: "1", technical: true } }, createElement(ErrorNotice, { error })));
  assert.doesNotMatch(html, /Copy details for support/);
});

test("quit and open again stands alone: no Try again beside it", () => {
  const html = renderToStaticMarkup(createElement(RecoveryContext.Provider, { value: recover() }, createElement(ErrorNotice, { error })));
  assert.doesNotMatch(html, /Try again/);
});

test("a Try again with nothing to press is a real Try again button, once", () => {
  const timedOut = toDisplayError(new ReachabilityFailure(publicError("prepare_timed_out")), "load");
  const html = renderToStaticMarkup(createElement(RecoveryContext.Provider, { value: recover() }, createElement(ErrorNotice, { error: timedOut })));
  assert.doesNotMatch(html, /<p[^>]*>Try again\.<\/p>/, "not faint text");
  assert.equal(html.match(/Try again/g)?.length, 1);
  assert.match(html, /<button[^>]*data-slot="button"[^>]*>Try again<\/button>/);
});
