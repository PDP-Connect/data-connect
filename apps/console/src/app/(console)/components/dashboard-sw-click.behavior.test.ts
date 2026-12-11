// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

// Runs the served service worker as the browser does, with a stand-in for `self`, and clicks notifications that
// were stored (or sent by a server not yet updated) with the addresses Apps and Activity used to have.
const ORIGIN = "https://console.example";
const source = readFileSync(new URL("../../../../public/pdpp-dashboard-sw.js", import.meta.url), "utf8");

async function clickThrough(storedUrl: unknown): Promise<string> {
  const handlers = new Map<string, (event: unknown) => void>();
  const opened: string[] = [];
  const navigated: string[] = [];
  const self = {
    addEventListener: (type: string, handler: (event: unknown) => void) => handlers.set(type, handler),
    clients: {
      claim: async () => undefined,
      matchAll: async () => [],
      openWindow: async (url: string) => { opened.push(url); },
    },
    location: { origin: ORIGIN },
    registration: { showNotification: async () => undefined },
    skipWaiting: () => undefined,
  };
  vm.runInNewContext(source, { self, URL, Date, Set });
  const waits: Promise<unknown>[] = [];
  handlers.get("notificationclick")?.({
    notification: { close: () => undefined, data: storedUrl === undefined ? {} : { url: storedUrl } },
    waitUntil: (promise: Promise<unknown>) => waits.push(promise),
  });
  await Promise.all(waits);
  assert.deepEqual(navigated, []);
  assert.equal(opened.length, 1);
  return opened[0] as string;
}

for (const [stored, opens] of [
  ["/grants", "/apps"],
  ["/grants?q=assistant", "/apps?q=assistant"],
  ["/grants/grant-1", "/apps/grant-1"],
  ["/grants/approvals/ap-1?from=email", "/apps/approvals/ap-1?from=email"],
  ["/grants/a/b/revoke", "/apps/a/b/revoke"],
  ["/audit", "/activity"],
  ["/audit?client_id=app-1", "/activity?client_id=app-1"],
  ["/audit/trace-1#top", "/activity/trace-1#top"],
  ["/apps/grant-1", "/apps/grant-1"],
  ["/grants/my%20app?from=notification#top", "/apps/my%20app?from=notification#top"],
  ["/syncs?day=2026-12-01&tag=x&tag=y", "/sync-history?day=2026-12-01&tag=x&tag=y"],
  ["/sources/fixture?tag=a&tag=b", "/sources/fixture?tag=a&tag=b"],
  ["/webhooks/fixture", "/webhooks/fixture"],
  ["/", "/"],
] as const) {
  test(`clicking a notification stored with ${stored} opens ${opens}`, async () => {
    assert.equal(await clickThrough(stored), `${ORIGIN}${opens}`);
  });
}

test("a stored dashboard address must match the URL the browser would open", async () => {
  assert.equal(await clickThrough("/apps/grant-1 "), `${ORIGIN}/sync-history`);
});

for (const refused of ["https://evil.example/grants", "//evil.example/apps", "/\\evil.example", "/grants/grant-1/revoke", "/admin", "javascript:alert(1)"]) {
  test(`clicking a notification stored with ${refused} falls back to Sync history`, async () => {
    assert.equal(await clickThrough(refused), `${ORIGIN}/sync-history`);
  });
}
