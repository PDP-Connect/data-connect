// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DeviceSourceInstance } from "../../lib/ref-client.ts";

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
const component = import("./connection-diagnostics.tsx");

// Risk: past its lease the check-in line keeps what the collector last said. A value with a name reads by
// that name; a value with none stays out of the sentence and shows as a labelled code.
const render = async (status: string | null) => {
  const { SourceHeartbeat } = await component;
  return renderToStaticMarkup(
    createElement(SourceHeartbeat, {
      source: {
        heartbeat_health: "stale",
        heartbeat_lease_ms: 600_000,
        last_heartbeat_status: status,
        last_heartbeat_at: "2026-01-01T00:00:00.000Z",
      } as unknown as DeviceSourceInstance,
    })
  );
};

test("a stale check-in with a named last status reads it by its name, not its raw value", async () => {
  const html = await render("starting");
  assert.match(html, /last reported “[^”]+”/);
  assert.doesNotMatch(html, /last reported "/);
  assert.doesNotMatch(html, /Code:/);
});

test("a stale check-in with an unnamed last status says so plainly and shows the labelled code, never the value in the sentence", async () => {
  const html = await render("novel_status_x");
  assert.match(html, /last reported something DataConnect has no name for\./);
  assert.match(html, /Code: <code class="font-mono">novel_status_x<\/code>/);
  assert.doesNotMatch(html, /last reported[^<]*novel_status_x/);
  assert.doesNotMatch(html, /title="[^"]*novel_status_x/);
});
