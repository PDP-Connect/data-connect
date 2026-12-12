// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
const files = ["history/load-sources.ts", "lib/load-local-collector-support.ts", "apps/load-apps.ts", "apps/load-source-names.ts", "syncs/source-technical-overview.tsx", "device-exporters/page.tsx", "sources/updates-ready-model.ts", "schedules/page.tsx", "schedules/owner-waits.ts", "explore/explore-peek-relationships.ts", "explore/page.tsx", "sources/[connector]/source-update-view-model.ts", "sources/[connector]/source-apps.tsx", "sources/[connector]/source-page.tsx", "sources/[connector]/add-another-account.tsx", "sources/add/service-context.ts", "data-sources/add/[connector]/page.tsx", "data-sources/[connector]/[stream]/page.tsx", "data-sources/[connector]/[stream]/health/page.tsx", "syncs/[runId]/load-one-sync.ts", "syncs/[runId]/technical-page.tsx", "sync-history/[runId]/stream/page.tsx", "apps/approvals/[approvalId]/page.tsx", "apps/grant-packages/[packageId]/page.tsx", "connect/browser-session/[connectorId]/launch/page.tsx", "connect/status/[connectionId]/page.tsx", "connect/status/[connectionId]/setup-status-name.ts", "connect/provider-auth/[connectorId]/page.tsx", "deployment/tokens/token-data.ts"];
test("server read loaders never turn a rejection into an anonymous empty fallback", async () => {
  const offenders: string[] = [];
  for (const file of files) {
    const src = await readFile(new URL(`../${file}`, import.meta.url), "utf8");
    for (const line of src.split("\n")) {
      if (/\.catch\(\(\)\s*=>\s*(?:\[\]|null|undefined|\(\{ data: \[\] \}\))/.test(line)) offenders.push(`${file}: ${line.trim()}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("owner-session and forwarding fallbacks preserve framework navigation", async () => {
  for (const file of ["./owner-token.ts", "../schedules/owner-waits.ts", "../settings/reachability-forward.ts", "../../api/reachability/[...path]/route.ts"]) {
    const src = await readFile(new URL(file, import.meta.url), "utf8");
    assert.match(src, /catch \(error\) \{\s*unstable_rethrow\(error\)/, file);
  }
});
