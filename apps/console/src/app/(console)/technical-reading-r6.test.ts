// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8");

test("source diagnostics share one seam with a verdict when no recovery block is shown", () => {
  const diagnostics = source("./sources/[connector]/connection-diagnostics.tsx");
  assert.match(diagnostics, /border-b.*renderedVerdict && !showRecoverySummary.*border-t/);
  assert.doesNotMatch(diagnostics, /className="group border-border\/70 border-y"/);
});

test("the trace actor divider cannot wrap away from its preceding word", () => {
  const trace = source("./activity/[traceId]/page.tsx");
  assert.ok(trace.includes("\\u00a0· ${first.actor_id}"));
});

test("the access list gives its raw identifier a readable label", () => {
  assert.match(source("./apps/technical/page.tsx"), /Access ID:<\/span>[\s\S]{0,190}<code[^>]*title=\{grant\.grant_id\}/);
});
