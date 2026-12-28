// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { validateConnectorManifest } from "../server/connector-manifest-validation.ts";
import { streamsOffAtFirst } from "../server/off-at-first.ts";
import { readShippedManifests } from "./helpers/shipped-manifests.ts";

const stream = (name: string, extra: Record<string, unknown> = {}) => ({ name, ...extra });

test("only a stream marked false is off at first", () => {
  const streams = [
    stream("messages"),
    stream("sessions", { selected_by_default: true }),
    stream("tool_calls", { required: true, selected_by_default: false }),
    stream("notes", { selected_by_default: "false" }),
    stream("usage", { selected_by_default: null }),
  ];
  assert.deepEqual(streamsOffAtFirst({ streams }), ["tool_calls"]);
});

test("a manifest that would leave nothing on marks nothing", () => {
  assert.deepEqual(streamsOffAtFirst({ streams: [stream("messages", { selected_by_default: false })] }), []);
});

test("a manifest without readable streams marks nothing", () => {
  for (const manifest of [null, undefined, "text", {}, { streams: null }, { streams: [null, 3, {}] }]) {
    assert.deepEqual(streamsOffAtFirst(manifest), []);
  }
});

test("the manifest check accepts the mark on every shipped connector with more than one stream", () => {
  let checked = 0;
  for (const { manifest } of readShippedManifests()) {
    const marked = structuredClone(manifest) as { streams?: { selected_by_default?: boolean }[] };
    const last = marked.streams?.at(-1);
    if (!last || marked.streams!.length < 2) continue;
    try {
      validateConnectorManifest(structuredClone(manifest) as Record<string, unknown>);
    } catch {
      continue; // Refused for a reason of its own, with or without the mark.
    }
    last.selected_by_default = false;
    assert.doesNotThrow(() => validateConnectorManifest(marked));
    assert.equal(streamsOffAtFirst(marked).length, 1);
    checked += 1;
  }
  assert.ok(checked > 0, "no shipped connector was checked");
});
