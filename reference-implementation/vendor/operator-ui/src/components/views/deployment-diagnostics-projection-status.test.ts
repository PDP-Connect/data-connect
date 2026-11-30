// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildDatasetSummaryProjectionStatusModel } from "../../lib/storage-footprint.ts";
import { DatasetSummaryProjectionStatus } from "./deployment-diagnostics-view.tsx";

async function rebuildAction(): Promise<void> {
  await Promise.resolve();
}

function render(projection: Parameters<typeof buildDatasetSummaryProjectionStatusModel>[0]): string {
  return renderToStaticMarkup(
    createElement(DatasetSummaryProjectionStatus, {
      rebuildAction,
      status: buildDatasetSummaryProjectionStatusModel(projection),
    })
  );
}

const NOTHING = { last_error: null, stale_since: null } as const;

test("a first rebuild already running shows progress and no Recompute button", () => {
  const html = render({ ...NOTHING, computed_at: null, rebuild_status: "running", state: "rebuilding" });
  assert.match(html, /Counting now/);
  assert.doesNotMatch(html, /Recompute now/);
  assert.doesNotMatch(html, /needs attention/);
});

test("a never-computed summary with nothing running still offers Recompute", () => {
  const html = render({ ...NOTHING, computed_at: null, rebuild_status: "idle", state: "rebuilding" });
  assert.match(html, /Never computed/);
  assert.match(html, /Recompute now/);
});

test("a failed rebuild still offers Recompute", () => {
  const html = render({ ...NOTHING, computed_at: null, rebuild_status: "failed", state: "failed" });
  assert.match(html, /Recompute now/);
});
