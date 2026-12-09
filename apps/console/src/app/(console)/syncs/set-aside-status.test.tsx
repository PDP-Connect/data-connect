// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { runStatusWithCollectionReportGaps } from "../lib/collection-report.ts";
import { setAsideItemsSentence } from "../lib/gap-reason-sentence.ts";
import { classifyKnownGaps, runStatusWithGaps, setAsideGaps, type KnownGap } from "../lib/run-gaps.ts";
import type { RefCollectionReportEntry } from "../lib/ref-client.ts";
import { describeTerminalRunStatus } from "./[runId]/run-detail-labels.ts";
import { resolveDisplayTerminalStatus } from "./[runId]/run-terminal-status.ts";
import { describeLastRunOutcome, recentSyncOutcome } from "./syncs-model.ts";

(globalThis as typeof globalThis & { React: typeof React }).React = React;
mock.module("server-only", { namedExports: {} });
import * as navigation from "next/navigation";
mock.module("next/navigation", { namedExports: { ...navigation, useRouter: () => ({ refresh() {}, replace() {} }) } });

const textOf = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

// One run: the connector said DONE (succeeded) and one item was set aside.
const SET_ASIDE_GAP: KnownGap = {
  kind: "detail_gap",
  message: "Repeated no-progress on this item; quarantined for connector diagnosis (siblings keep recovering).",
  reason: "quarantined",
  recovery_hint: { action: "not_retriable", retryable: false },
  scope: { parent_stream: null, record_key: "msg_1" },
  stream: "messages",
};
const REPORT_ENTRY = {
  collected: 12, considered: 12, coverage_condition: "terminal_gap", forward_disposition: "none",
  pending_detail_gaps: 0, skipped: null, stream: "messages",
} as unknown as RefCollectionReportEntry;

test("a set-aside item keeps the technical status and uses plain copy on person-facing pages", async () => {
  // Run page: the run's own gaps decide.
  const coverageGapCount = classifyKnownGaps([SET_ASIDE_GAP]).coverageGaps.length;
  const runPage = resolveDisplayTerminalStatus({ coverageGapCount, envelopeTerminal: "completed", inPageTerminalStatus: "succeeded" });
  assert.equal(runPage, "succeeded_with_gaps");
  assert.equal(describeTerminalRunStatus(runPage!), "succeeded with gaps");

  // Source page and technical overview: the collection report decides.
  const sourceStatus = runStatusWithCollectionReportGaps("succeeded", [REPORT_ENTRY]);
  assert.equal(sourceStatus, runPage, "the source page derives the same status");
  assert.equal(describeLastRunOutcome({ failed: false, status: sourceStatus }), "Finished · some records not copied");
  assert.equal(recentSyncOutcome(sourceStatus), "partial");

  // Sync history: the persisted run's missing list decides. It stays "finished" in storage.
  const { SyncDayRows } = await import("./day/sync-day-view.tsx");
  const { HistoryRuns } = await import("./history-runs.tsx");
  const entry = { id: "run_1", history_id: "h1", connection_id: "conn_1", connector_id: "northwind", outcome: "finished", records: 12, at: "2026-12-01T12:00:00.000Z", cause: null, missing: [{ stream: "messages", retryable: false }], trigger: "scheduled" };
  const sources = [{ id: "conn_1", name: "Northwind", serviceName: "Northwind", connector: "northwind" }];
  const day = textOf(renderToStaticMarkup(React.createElement(SyncDayRows, { name: "Northwind", day: "2026-12-01", offset: 0, rows: [entry] as never, sources: sources as never })));
  assert.match(day, /Finished · some records not copied/);
  const history = textOf(renderToStaticMarkup(React.createElement(HistoryRuns, { language: "en-US", rows: [entry] as never, sources: sources as never, offset: 0 })));
  assert.match(history, /Finished · some records not copied/);
  const clean = textOf(renderToStaticMarkup(React.createElement(SyncDayRows, { name: "Northwind", day: "2026-12-01", offset: 0, rows: [{ ...entry, missing: [] }] as never, sources: sources as never })));
  assert.doesNotMatch(clean, /with gaps/);

  // Plain run page.
  const { oneSyncPractice } = await import("./[runId]/one-sync-model.ts");
  const { OneSyncView } = await import("./[runId]/one-sync-view.tsx");
  const model = { ...oneSyncPractice("finished", Date.now()), missing: [{ name: "Messages", canRetry: false }], setAside: ["Messages"] };
  const run = textOf(renderToStaticMarkup(React.createElement(OneSyncView, { language: "en-US", model, offset: 0, practice: true })));
  assert.match(run, /finished\. Some records weren(?:&#x27;|\x27)t copied\./);
  assert.match(run, /1 message could not be copied after several tries, so DataConnect set it aside\./);
  assert.doesNotMatch(run, /The rest keeps syncing/);
  assert.doesNotMatch(run, /quarantined|not retriable|diagnosis|Retry/);
  const usaa = { ...model, connector: "usaa", name: "USAA", setAside: ["usaa transactions"] };
  const usaaRun = textOf(renderToStaticMarkup(React.createElement(OneSyncView, { language: "en-US", model: usaa, offset: 0, practice: true })));
  assert.match(usaaRun, /1 USAA transaction could not be copied/);
});

test("the shared derivation only turns a finished run into 'with gaps'", () => {
  assert.equal(runStatusWithGaps("succeeded", true), "succeeded_with_gaps");
  assert.equal(runStatusWithGaps("finished", true), "succeeded_with_gaps");
  assert.equal(runStatusWithGaps("succeeded", false), "succeeded");
  assert.equal(runStatusWithGaps("failed", true), "failed");
  assert.equal(runStatusWithGaps("cancelled", true), "cancelled");
  assert.deepEqual(setAsideGaps([SET_ASIDE_GAP, { ...SET_ASIDE_GAP, reason: "rate_limited" }]), [SET_ASIDE_GAP]);
});

test("the set-aside sentence names the kind when it is known and never a raw stream name", () => {
  const tail = "The rest keeps syncing.";
  assert.equal(setAsideItemsSentence([]), null);
  assert.equal(setAsideItemsSentence([null]), `1 item could not be copied after several tries, so DataConnect set it aside. ${tail}`);
  assert.equal(setAsideItemsSentence(["Messages"]), `1 message could not be copied after several tries, so DataConnect set it aside. ${tail}`);
  assert.equal(setAsideItemsSentence(["Your replies"]), `1 reply could not be copied after several tries, so DataConnect set it aside. ${tail}`);
  assert.equal(setAsideItemsSentence(["Address"]), `1 item could not be copied after several tries, so DataConnect set it aside. ${tail}`);
  assert.equal(setAsideItemsSentence(["Messages", "Messages", "Messages"]), `3 messages could not be copied after several tries, so DataConnect set them aside. ${tail}`);
  assert.equal(setAsideItemsSentence(["Messages", "Photos"]), `2 items could not be copied after several tries, so DataConnect set them aside. ${tail}`);
  assert.equal(setAsideItemsSentence(["Messages", null]), `2 items could not be copied after several tries, so DataConnect set them aside. ${tail}`);
});

test("a set-aside kind keeps proper nouns and the service's own spelling mid-sentence", () => {
  const usaa = { displayName: "USAA" };
  assert.match(setAsideItemsSentence(["Your USAA transactions"], usaa) ?? "", /^1 USAA transaction could not/);
  assert.match(setAsideItemsSentence(["usaa transactions", "usaa transactions"], usaa) ?? "", /^2 USAA transactions could not/);
  assert.match(setAsideItemsSentence(["Posts you liked on X", "Posts you liked on X"]) ?? "", /^2 posts you liked on X could not/);
  assert.match(setAsideItemsSentence(["Messages"]) ?? "", /^1 message could not/);
  const takeout = { displayName: "Google Takeout" };
  assert.match(setAsideItemsSentence(["Your Google photos"], takeout) ?? "", /^1 Google photo could not/);
  assert.match(setAsideItemsSentence(["Your Google photos", "Your Google photos"], takeout) ?? "", /^2 Google photos could not/);
  assert.match(setAsideItemsSentence(["Videos you liked on TikTok", "Videos you liked on TikTok"], { displayName: "TikTok" }) ?? "", /^2 videos you liked on TikTok could not/);
});
