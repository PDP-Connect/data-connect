// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildRecoveryDemoModel } from "./sources/[connector]/source-detail-demo-data.ts";

const source = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8");

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });

test("More detail draws exactly one seam after the last visible diagnostics panel", async () => {
  const { ConnectionDiagnostics } = await import("./sources/[connector]/connection-diagnostics.tsx");
  const demo = buildRecoveryDemoModel(16, true);
  assert.ok(demo.connectionRenderedVerdict);
  assert.ok(demo.connectionHealth);
  const verdict = { ...demo.connectionRenderedVerdict, required_actions: [] };
  for (const withVerdict of [false, true]) {
    for (const showRecoverySummary of [false, true]) {
      for (const content of ["none", "recovery", "drain", "both"] as const) {
        const hasRecovery = content === "recovery" || content === "both";
        const hasDrain = content === "drain" || content === "both";
        const description = `${withVerdict}/${showRecoverySummary}/${content}`;
        const html = renderToStaticMarkup(React.createElement(ConnectionDiagnostics, {
          connectionHealth: hasRecovery ? demo.connectionHealth : null,
          connectionId: null,
          connectorId: null,
          sourceInstances: [],
          sourceInstancesError: null,
          schedule: null,
          scheduleError: null,
          localDeviceProgress: hasDrain ? {
            ...demo.overview.localDeviceProgress!,
            records_pending: 2,
            outbox_counts: null,
          } : null,
          now: null,
          person: { language: "en-US", zone: 0 },
          providerOrigin: null,
          renderedVerdict: withVerdict ? verdict : null,
          showRecoverySummary,
        }));
        const { document } = new JSDOM(html).window;
        const details = document.querySelector('[data-testid="diagnostics-details"]');
        assert.ok(details, description);
        assert.equal(Boolean(document.querySelector('[data-testid="rendered-verdict"]')), withVerdict, description);
        assert.equal(Boolean(document.querySelector('[data-testid="diagnostics-recovery-panel"]')), showRecoverySummary && hasRecovery, description);
        assert.equal(Boolean(document.querySelector('[data-testid="diagnostics-background-drain"]')), showRecoverySummary && hasDrain, description);
        const preceding = details.previousElementSibling;
        const precedingBottom = preceding?.classList.contains("border-y") || preceding?.classList.contains("border-b");
        assert.equal(Number(Boolean(precedingBottom)) + Number(details.classList.contains("border-t")), 1, description);
        assert.ok(details.classList.contains("border-b"), description);
      }
    }
  }
});

test("the trace actor line has no separator that can end a line alone", () => {
  const trace = source("./activity/[traceId]/page.tsx");
  // A long id wraps to its own line on a phone; in brackets it never leaves a bare "·" at a line's end.
  assert.ok(trace.includes('.join(" ")} (${first.actor_id})`'));
  assert.ok(!trace.includes("· ${first.actor_id}`"));
});

test("the access list gives its raw identifier a readable label", () => {
  assert.match(source("./apps/technical/page.tsx"), /Access ID:<\/span>[\s\S]{0,190}<code[^>]*title=\{grant\.grant_id\}/);
});
