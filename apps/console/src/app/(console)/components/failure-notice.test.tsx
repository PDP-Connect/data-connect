// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buttonClass } from "./button.tsx";
import { FailureNotice } from "./failure-notice.tsx";
import { TryAgainLink } from "./try-again.tsx";

// The shared UI package is compiled outside this app's tsconfig, so its JSX reads a global React.
Object.assign(globalThis, { React });

test("a failure is one sentence in a notice with a real Try again button beside it", () => {
  const html = renderToStaticMarkup(<FailureNotice retry={<TryAgainLink href="/x?y=1" />}>Couldn’t check your data sources.</FailureNotice>);
  assert.equal(html.match(/Couldn’t check your data sources\./g)?.length, 1);
  assert.ok(html.includes("border-destructive/30"), "the shared notice box, not a styled paragraph");
  assert.ok(html.includes(`<a class="${buttonClass({ tone: "outlined" })}" href="/x?y=1">Try again</a>`), "a pressable control to the exact address it was given");
  assert.doesNotMatch(html, /rr-g-btn--quiet|rr-g-inline|underline/u, "not faint text or a bare link");
});

test("a notice with no retry draws no retry", () => {
  assert.doesNotMatch(renderToStaticMarkup(<FailureNotice>Checking.</FailureNotice>), /Try again/u);
});
