// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// biome-ignore-all lint/performance/useTopLevelRegex: Keep copy assertions beside the states they exercise.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { shouldPollConnectionSetup } from "./connect-status-poll.ts";

const PAGE_FILE = fileURLToPath(new URL("./page.tsx", import.meta.url));
const BODY_FILE = fileURLToPath(new URL("./first-sync-body.tsx", import.meta.url));

// Design "Page 3" (repair round 1): the result is the page heading beside one logo, there is no
// "Back to Data sources", and the schedule is read the way the data source's own page reads it.
test("setup status shows one headline with one logo and no Details fold (design Page 3, banned list 1 and 4)", async () => {
  const page = await readFile(PAGE_FILE, "utf8");
  const body = await readFile(BODY_FILE, "utf8");
  assert.match(page, /<FirstSyncBody/);
  assert.match(body, /title=\{headingWords\(outcome\.title\)\}/);
  assert.equal((body.match(/<ConnectTask/g) ?? []).length, 1);
  assert.doesNotMatch(body, /<ConnectorMark/);
  assert.doesNotMatch(page + body, /<details/);
  assert.doesNotMatch(page + body, /Back to Data sources/);
  assert.match(page, /getConnectorSchedule\(status\.connector_id, \{ connectorInstanceId: status\.connection_id \}\)/);
  assert.match(page, /resumeConnectionAction/);
});


test("the status page separates failed result reads from unknown counts and keeps retries scoped", async () => {
  const page = await readFile(PAGE_FILE, "utf8");
  const body = await readFile(BODY_FILE, "utf8");
  assert.match(page, /resultUnavailable: !\(timelineRead\.available && runStatusRead\.available\)/);
  assert.match(page, /getCopiedKinds\(events, terminal\)/);
  assert.match(page, /scheduleReadApplies\(status\)\s+\? readResult\(\s*getConnectorSchedule\(/);
  assert.match(page, /scheduleUnavailable: !scheduleRead\.available/);
  assert.match(page, /facts\.scheduleUnavailable && !facts\.resultUnavailable[\s\S]*?role="alert"/);
  assert.match(page, /runConnectorNowAction\(connectorId, accountId\)/);
  assert.match(body, /<a className=\{className\} href=\{link\.href\}>\{link\.label\}<\/a>/);
});

test("a failed result read still polls when the sync is running or pending", () => {
  assert.equal(shouldPollConnectionSetup(false, "unavailable", { running: true, pending: false }), true);
  assert.equal(shouldPollConnectionSetup(false, "unavailable", { running: false, pending: true }), true);
  assert.equal(shouldPollConnectionSetup(false, "unavailable", { running: false, pending: false }), false);
});

test("a retry exception uses the failure redirect and preserves framework redirects", async () => {
  const page = await readFile(PAGE_FILE, "utf8");
  assert.match(page, /runConnectorNowAction\(connectorId, accountId\)[\s\S]*?catch \(error\) \{\s*unstable_rethrow\(error\);[\s\S]*?redirect\(resultHref\(accountId, runId, \{ retryFailed: true \}\)\)/);
});
