// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import * as causes from "../lib/sync-cause.ts";

const displayCurrent = "This source opens a browser. Install Xvfb to sync it in the background, or choose Sync now.";
const displayFact = "This background sync could not open its browser.";
const networkFact = "DataConnect could not reach everything it needed to sync Example.";
const networkAdvice = "Check the internet connection of the computer DataConnect runs on, and any server address you entered for Example.";

test("ordinary cause rows keep current words and expose authored historical facts", () => {
  for (const [reason, today, fact, advice] of [
    ["private_display_unavailable", displayCurrent, displayFact, "Install Xvfb to sync it in the background, or choose Sync now."],
    ["ECONNREFUSED", networkFact + " " + networkAdvice, networkFact, networkAdvice],
    ["upstream_unavailable", "Example was not available.", "Example was not available.", undefined],
    ["rate_limited", "Example asked DataConnect to slow down.", "Example asked DataConnect to slow down.", undefined],
    ["surface_start_failed", "DataConnect could not start its browser.", "DataConnect could not start its browser.", undefined],
    ["headed_browser_unavailable", "DataConnect could not start its browser.", "DataConnect could not start its browser.", undefined],
    ["ingest_http_error", "DataConnect could not save the copies because its storage refused them.", "DataConnect could not save the copies because its storage refused them.", undefined],
    ["connector_protocol_violation", "DataConnect could not use the copy from Example.", "DataConnect could not use the copy from Example.", undefined],
    ["connector_exit_without_done", "The sync stopped before it reported a result.", "The sync stopped before it reported a result.", undefined],
    ["stream_collection_failed", "DataConnect could not copy some records from Example.", "DataConnect could not copy some records from Example.", undefined],
    ["launch_failed", "DataConnect could not start this sync.", "DataConnect could not start this sync.", undefined],
    ["implementation_changed_before_launch", "DataConnect could not start this sync.", "DataConnect could not start this sync.", undefined],
    ["controller_restarted", "DataConnect restarted before the sync finished.", "DataConnect restarted before the sync finished.", undefined],
    ["queued_before_upgrade", "DataConnect was updated while this sync was waiting, so it did not run.", "DataConnect was updated while this sync was waiting, so it did not run.", undefined],
    ["run_timed_out", "DataConnect stopped the sync because it took too long.", "DataConnect stopped the sync because it took too long.", undefined],
  ] as const) {
    const current = causes.resolveSyncCause({ reason }, "Example");
    assert.equal(current.sentence, today);
    assert.equal(current.history?.fact, fact);
    assert.equal(current.history?.advice, advice);
    const history = causes.resolveHistorySyncCause({ reason }, "Example");
    assert.equal(history.sentence, fact);
    assert.equal(history.action, current.action);
    if (advice) assert.ok(!history.sentence.includes(advice));
  }
});

test("exact stored display wording is historical only; current source words are not rewritten", () => {
  for (const stored of [displayCurrent, "This source opens a browser. Install Xvfb to sync it in the background."]) {
    assert.equal(causes.resolveHistorySyncCause({ error: stored }, "Example").sentence, displayFact);
  }
  assert.equal(causes.PRIVATE_DISPLAY_UNAVAILABLE_SENTENCE, displayCurrent);
  assert.equal(causes.PRIVATE_DISPLAY_UNAVAILABLE_NO_START_SENTENCE, "This source opens a browser. Install Xvfb to sync it in the background.");
  assert.equal(causes.PRIVATE_DISPLAY_WAS_UNAVAILABLE_SENTENCE, "The last background sync could not open its browser.");
  assert.equal(causes.resolveSyncCause({ reason: "private_display_unavailable" }, "Example").sentence, displayCurrent);
  assert.notEqual(causes.resolveHistorySyncCause({ error: displayCurrent + " unrelated" }, "Example").sentence, displayFact);
});

test("ordinary stopped rows have a historical head and do not borrow a present retry", () => {
  for (const [reason, current, fact] of [
    ["protocol_capability_unsupported", "Example can’t sync with this version of DataConnect.", "Example could not sync with that version of DataConnect."],
    ["connector_declaration_faulty", "Example’s connector has a fault that stops it syncing.", "Example’s connector had a fault that stopped it syncing."],
    ["ingest_storage_stalled", "This sync stopped because DataConnect could not save for 20 minutes. That is a fault in DataConnect, not in Example.", "This sync stopped because DataConnect could not save for 20 minutes. That is a fault in DataConnect, not in Example."],
  ] as const) {
    const cause = causes.resolveSyncCause({ reason }, "Example");
    assert.equal(cause.sentence, current);
    assert.equal(causes.resolveHistorySyncCause({ reason }, "Example").sentence, fact);
    assert.ok(cause.stop);
    assert.equal(causes.historyStopHead(cause.stop, "Example"), fact);
    assert.equal(causes.historyStopList(cause.stop), cause.stop.history?.list ?? cause.stop.list(false));
  }
});
