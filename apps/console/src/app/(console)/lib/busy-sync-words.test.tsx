// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { syncDaySentence } from "../syncs/daily-syncs-view.tsx";
import { HistoryRuns } from "../syncs/history-runs.tsx";
import type { HistorySource } from "../history/source-names.ts";
import { buildSourcesDemoSummaries } from "../sources/sources-demo-data.ts";
import type { RefConnectorSummary, SyncDay, SyncEntry } from "./ref-client.ts";
import { sourceStatusWords } from "./source-status-words.ts";
import { busySyncListLine, resolveSyncCause } from "./sync-cause.ts";

// The brand icon in a row needs React in scope, as in the other rendered history tests.
(globalThis as typeof globalThis & { React: typeof React }).React = React;

const BUSY = "ingest_endpoint_saturated";
const STOPPED = "This sync stopped because DataConnect was busy saving other data.";
const PAUSED = "This sync paused because DataConnect was busy saving other data.";
const NEXT_CHECK = "DataConnect will try again at the next check.";

function busySource(trigger: string | undefined, accepted: number | undefined, armed = true): RefConnectorSummary {
  const base = buildSourcesDemoSummaries("mixed")[0]!;
  return {
    ...base,
    display_name: "Northwind",
    connector_display_name: "Northwind",
    last_run: {
      ...base.last_run!,
      failure_reason: BUSY,
      status: "failed",
      ...(accepted === undefined ? {} : { records_accepted: accepted }),
      ...(trigger === undefined ? {} : { trigger_kind: trigger }),
    },
    owner_state: { ...base.owner_state!, resolver: "system_degraded" as const },
    schedule: { ...base.schedule!, enabled: armed },
  };
}
const words = (source: RefConnectorSummary) => sourceStatusWords(source, { now: new Date("2026-06-13T00:00:00Z") });

test("a scheduled sync that stopped because DataConnect was busy says it paused and will try again", () => {
  const some = words(busySource("scheduled", 1200));
  assert.equal(some.words, `${PAUSED} Copied at least 1,200 records. ${NEXT_CHECK}`);
  assert.equal(some.action, null);
  assert.equal(words(busySource("scheduled", 0)).words, `${PAUSED} ${NEXT_CHECK}`);
  assert.equal(words(busySource("retry", undefined)).words, `${PAUSED} ${NEXT_CHECK}`);
  assert.match(words(busySource("scheduled", 1)).words, /Copied at least 1 record\. /);
});

test("a sync the person started says it stopped and offers to sync again", () => {
  const some = words(busySource("manual", 1200));
  assert.equal(some.words, `${STOPPED} Copied at least 1,200 records.`);
  assert.equal(some.action?.label, "Sync again to copy the rest.");
  assert.equal(some.action?.kind, "sync_now");
  const none = words(busySource("manual", 0));
  assert.equal(none.words, STOPPED);
  assert.equal(none.action?.label, "Sync again");
  assert.equal(words(busySource("manual", undefined)).words, STOPPED);
});

test("a scheduled sync with no armed schedule stops and offers to sync again, as a person-started one does", () => {
  const stopped = words(busySource("scheduled", 40, false));
  assert.equal(stopped.words, `${STOPPED} Copied at least 40 records.`);
  assert.equal(stopped.action?.label, "Sync again to copy the rest.");
});

test("a scheduled sync that has backed off after three failures still reads as paused while a check is armed", () => {
  const source = busySource("scheduled", 0);
  const backedOff = {
    ...source,
    schedule: {
      ...source.schedule!,
      scheduler_backoff: {
        backoff_applied: true,
        consecutive_failures: 3,
        effective_interval_ms: 86_400_000,
        next_run_at: "2026-06-14T08:00:00Z",
        reason_class: "failure:ingest_endpoint_saturated",
        recommended_health_state: "cooling_off" as const,
      },
    },
  };
  assert.equal(words(backedOff).words, `${PAUSED} ${NEXT_CHECK}`);
});

test("the busy words name no update, no code and no other person", () => {
  for (const source of [
    busySource("scheduled", 5),
    busySource("manual", 5),
    busySource("manual", 0),
    busySource(undefined, undefined),
  ]) {
    const text = words(source).words;
    assert.doesNotMatch(text, /update|ingest_endpoint_saturated|saturated|checking/i);
  }
  const cause = resolveSyncCause({ reason: BUSY }, "Northwind");
  assert.equal(cause.sentence, STOPPED);
  assert.equal(cause.known, true);
  assert.equal(cause.busy, true);
});

test("the recent-syncs list says Paused for a retry that is armed and Stopped otherwise, never the code", () => {
  const entry = (trigger: string, id: string): SyncEntry => ({
    at: "2026-06-12T08:00:00Z",
    started_at: "2026-06-12T08:00:00Z",
    completed_at: "2026-06-12T08:01:00Z",
    connection_id: "cin_busy",
    connector_id: "gmail",
    cause: BUSY,
    evidence: { connector_error: null, error: null, reason: BUSY },
    history_id: id,
    id,
    outcome: "failed",
    records: 12,
    trigger,
  });
  const armed: HistorySource = { connector: "gmail", id: "cin_busy", name: "Northwind", retryArmed: true };
  const html = (rows: SyncEntry[], sources: HistorySource[]) =>
    renderToStaticMarkup(createElement(HistoryRuns, { offset: 0, rows, sources }));
  const scheduled = html([entry("scheduled", "run_a")], [armed]);
  assert.match(scheduled, new RegExp(`${busySyncListLine(true).replace(".", "\\.")}`));
  assert.match(html([entry("manual", "run_b")], [armed]), /Stopped: DataConnect was busy\./);
  assert.match(
    html([entry("scheduled", "run_c")], [{ ...armed, retryArmed: false }]),
    /Stopped: DataConnect was busy\./
  );
  for (const markup of [scheduled, html([entry("manual", "run_b")], [armed])])
    assert.doesNotMatch(markup, /ingest_endpoint_saturated|storage/);
  assert.equal(busySyncListLine(true), "Paused: DataConnect was busy.");
  assert.equal(busySyncListLine(false), "Stopped: DataConnect was busy.");
});

test("a day row says Paused or Stopped from the newest sync's trigger", () => {
  const day = (trigger: string): SyncDay => ({
    cause: BUSY,
    connection_id: "cin_busy",
    connector_id: "gmail",
    could_not_start: 0,
    day: "2026-06-12",
    evidence: { connector_error: null, error: null, reason: BUSY },
    failed: 1,
    finished: 0,
    interrupted: 0,
    last_at: "2026-06-12T08:01:00Z",
    last_outcome: "failed",
    last_trigger: trigger,
    manual: trigger === "manual" ? 1 : 0,
    ran: 1,
    records: 0,
    stopped: 0,
  });
  assert.equal(syncDaySentence(day("scheduled"), "Northwind", [], true), "Paused: DataConnect was busy.");
  assert.equal(syncDaySentence(day("manual"), "Northwind", [], true), "Stopped: DataConnect was busy.");
  assert.equal(syncDaySentence(day("scheduled"), "Northwind", [], false), "Stopped: DataConnect was busy.");
});

// Failure codes the runtime and the scheduler can write. Every one needs an entry in the sync-cause table, so a
// failed sync gets words and not "DataConnect doesn't know why". These have none yet; a new code must not join them.
const NOT_YET_WORDED: Record<string, string> = {
  authentication_error: "failure without its own words yet",
  connector_reported_failed: "the connector's own error carries the cause",
  controller_terminated_before_run_finished: "shown as an interrupted sync, not a failure",
  grant_consumed: "grant lifecycle, the connector is disabled",
  grant_expired: "grant lifecycle, the connector is disabled",
  grant_invalid: "grant lifecycle, the connector is disabled",
  grant_revoked: "grant lifecycle, the connector is disabled",
  ingest_envelope_contract_violation: "failure without its own words yet",
  ingest_response_invalid: "failure without its own words yet",
  permission_error: "failure without its own words yet",
  protocol_capability_unsupported: "failure without its own words yet",
  quarantined: "failure without its own words yet",
  scheduler_dispatch_wedged: "failure without its own words yet",
  store_unreadable: "failure without its own words yet",
  connector_reported_cancelled: "a cancellation, shown as Stopped",
  owner_cancel_forced: "a cancellation, shown as Stopped",
  owner_cancelled: "a cancellation, shown as Stopped",
};

const RUNTIME_DIR = join(import.meta.dirname, "../../../../../../reference-implementation/runtime");
function sources(directory: string, found: string[] = []): string[] {
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) sources(path, found);
    else if (path.endsWith(".ts") && !path.endsWith(".test.ts")) found.push(path);
  }
  return found;
}
function writtenFailureCodes(): Set<string> {
  const codes = new Set<string>();
  for (const file of sources(RUNTIME_DIR)) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(
      /(?:failure_reason|failureReason|terminal_reason|terminalReason)\??\s*[:=]\s*"([a-z][a-z0-9_]+)"/g
    ))
      codes.add(match[1]!);
    for (const match of text.matchAll(/_FAILURE_REASON\s*=\s*"([a-z][a-z0-9_]+)"/g)) codes.add(match[1]!);
  }
  const types = readFileSync(join(RUNTIME_DIR, "scheduler-domain-types.ts"), "utf8");
  for (const union of types.matchAll(/type Terminal\w+Reason =([^;]+);/g))
    for (const member of union[1]!.matchAll(/"([a-z_]+)"/g)) codes.add(member[1]!);
  return codes;
}

test("every failure code the runtime writes has words in the sync-cause table, or is listed as not yet worded", () => {
  const codes = writtenFailureCodes();
  assert.ok(codes.has(BUSY), "the scan finds the busy code, so it is reading the right files");
  assert.ok(codes.size > 15);
  const unworded = [...codes].filter(
    (code) => !resolveSyncCause({ reason: code }, "Northwind").known && !(code in NOT_YET_WORDED)
  );
  assert.deepEqual(unworded, [], "add an entry for each new failure code in lib/sync-cause.ts");
  const stale = Object.keys(NOT_YET_WORDED).filter(
    (code) => resolveSyncCause({ reason: code }, "Northwind").known || !codes.has(code)
  );
  assert.deepEqual(stale, [], "drop codes from the list once they have words or stop being written");
});
