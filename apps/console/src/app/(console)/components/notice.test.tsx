// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { Callout } from "@pdpp/operator-ui/components/primitives";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// The shared UI package is compiled outside this app's tsconfig, so its JSX reads a global React.
Object.assign(globalThis, { React });

test("existing warning, info and temperature callouts retain their visual classes without live announcements", () => {
  for (const [tone, background] of [["warning", "bg-callout-warning-bg"], ["info", "bg-callout-info-bg"]] as const) {
    const markup = renderToStaticMarkup(
      <Callout tone={tone} className="mb-6" title="Context">Details</Callout>,
    );
    assert.ok(markup.includes(background));
    assert.match(markup, /\bmb-6\b/u);
    assert.doesNotMatch(markup, /\brole=/u);
  }
  assert.match(renderToStaticMarkup(<Callout surface="human">Details</Callout>), /data-surface="human"/u);
});

test("danger and neutral stay static by default and the caller owns margins", () => {
  const danger = renderToStaticMarkup(<Callout tone="danger" className="mb-6">Details</Callout>);
  assert.ok(danger.includes("border-destructive/30"));
  assert.match(danger, /\bmb-6\b/u);
  assert.doesNotMatch(danger, /\bmb-8\b|\brole=/u);
  const neutral = renderToStaticMarkup(<Callout tone="neutral" surface="human">Details</Callout>);
  assert.match(neutral, /border-border\/80/u);
  assert.doesNotMatch(neutral, /data-surface=|\brole=/u);
});

test("only an explicitly live Callout sets a screen-reader role", () => {
  assert.match(renderToStaticMarkup(<Callout tone="warning" live="polite">Checking</Callout>), /role="status"/u);
  assert.match(renderToStaticMarkup(<Callout tone="danger" live="assertive">Stopped</Callout>), /role="alert"/u);
  assert.match(renderToStaticMarkup(<Callout surface="human" live="polite">Checking</Callout>), /role="status"/u);
});
