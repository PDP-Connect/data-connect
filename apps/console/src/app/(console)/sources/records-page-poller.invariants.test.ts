// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Data sources picks a cadence even when idle and shares the refresh mechanism with run detail. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const POLLER_FILE = `${HERE}records-page-poller.tsx`;
const PAGE_FILE = `${HERE}../data-sources/page.tsx`;

// ── Poller: client component, always-on interval, pure-cadence, cleanup ───────

const POLLER_IS_CLIENT_RE = /^"use client";/;
const POLLER_TAKES_RUNNING_PROP_RE = /export function RecordsPagePoller\(\{ children, readAt, running \}: \{ children: ReactNode; readAt: number; running: boolean \}\)/;
const POLLER_IMPORTS_CADENCE_RE = /import \{ recordsPollIntervalMs \} from "\.\/records-poll-interval\.ts"/;
const SHARED_REFRESH_CADENCE_RE = /useVisibleRouteRefresh\(recordsPollIntervalMs\(running\), readAt\)/;

test("records poller is a client component driven by the pure cadence module", async () => {
  const src = await readFile(POLLER_FILE, "utf8");
  assert.match(src, POLLER_IS_CLIENT_RE);
  assert.match(src, POLLER_TAKES_RUNNING_PROP_RE);
  assert.match(src, POLLER_IMPORTS_CADENCE_RE);
});

test("records poller uses the shared visible refresh for running and idle cadence", async () => {
  const src = await readFile(POLLER_FILE, "utf8");
  assert.match(src, SHARED_REFRESH_CADENCE_RE);
  assert.doesNotMatch(src, /setInterval\(/);
});

// ── Page wiring: always mount, pass running not enabled ───────────────────────

const PAGE_MOUNTS_POLLER_WITH_RUNNING_RE = /<RecordsPagePoller readAt=\{requestTime\(\)\} running=\{runningCount > 0\}>[\s\S]*<SourcesView/;
const PAGE_NO_ENABLED_PROP_RE = /RecordsPagePoller enabled=/;

test("records page mounts the poller unconditionally and passes running, not enabled", async () => {
  const src = await readFile(PAGE_FILE, "utf8");
  // The slot is always present in the JSX (not conditionally rendered), and it
  // carries the run state as `running` so the poller can pick its cadence.
  assert.match(src, PAGE_MOUNTS_POLLER_WITH_RUNNING_RE);
  assert.doesNotMatch(src, PAGE_NO_ENABLED_PROP_RE, "the removed `enabled` gate must not be passed");
});
