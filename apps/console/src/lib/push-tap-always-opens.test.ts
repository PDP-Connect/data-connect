// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const previous = "https://previous.example";
const current = "https://current.example";
const target = "/notifications?view=all#latest";
const worker = readFileSync(new URL("../../public/pdpp-dashboard-sw.js", import.meta.url), "utf8");
type WindowFixture = { url: string; focus: () => Promise<unknown>; navigate: (url: string) => Promise<unknown> };

function fixture({
  clients = [],
  fetchConfig = () => Promise.resolve(Response.json({ current_web_origin: current })),
  onOpen = () => Promise.resolve(null),
}: {
  clients?: WindowFixture[];
  fetchConfig?: (signal: AbortSignal | null | undefined) => Promise<Response>;
  onOpen?: () => Promise<unknown>;
} = {}) {
  const opened: string[] = [];
  const requests: { url: string; options: RequestInit }[] = [];
  const listeners = new Map<string, (event: unknown) => unknown>();
  runInNewContext(worker, {
    AbortSignal: { timeout: (ms: number) => { assert.equal(ms, 1500); return AbortSignal.timeout(5); } },
    URL,
    fetch: (url: string, options: RequestInit) => {
      requests.push({ url, options });
      return fetchConfig(options.signal);
    },
    self: {
      addEventListener: (name: string, listener: (event: unknown) => unknown) => listeners.set(name, listener),
      clients: {
        matchAll: () => Promise.resolve(clients),
        openWindow: (url: string) => { opened.push(url); return onOpen(); },
      },
      location: { origin: previous },
    },
  });
  function click() {
    let pending: Promise<unknown> | undefined;
    listeners.get("notificationclick")?.({
      notification: { close() {}, data: { url: target } },
      waitUntil: (promise: Promise<unknown>) => { pending = promise; },
    });
    assert.ok(pending);
    return pending;
  }
  return { click, opened, requests };
}
function windowAt(url: string, log: string[]): WindowFixture {
  return {
    url,
    async focus() { log.push("focus"); },
    async navigate(next: string) {
      log.push(next);
      return windowAt(next, log);
    },
  };
}

test("a config read that times out falls back to the notification path on the worker origin", async () => {
  const f = fixture({
    fetchConfig: (signal) => new Promise((_resolve, reject) => {
      assert.ok(signal);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  });
  // AbortSignal.timeout uses an unref'd timer; hold a bounded native timer for this fixture.
  const timer = setTimeout(() => {}, 25);
  try { await f.click(); } finally { clearTimeout(timer); }
  assert.deepEqual(f.opened, [previous + target]);
  assert.equal(f.requests[0]?.url, previous + "/_ref/web-push/config");
  assert.equal(f.requests[0]?.options.credentials, "same-origin");
  assert.equal(f.requests[0]?.options.redirect, "error");
  assert.equal(f.requests[0]?.options.signal?.aborted, true);
});

test("an existing window on the configured origin is focused and navigated instead of opening another", async () => {
  const log: string[] = [];
  const f = fixture({ clients: [windowAt(current + "/sources", log)] });
  await f.click();
  assert.deepEqual(f.opened, []);
  assert.deepEqual(log, ["focus", current + target]);
});

for (const outcome of ["reject", "null", "wrong path"] as const) {
  test(`a moved-origin window whose navigation returns ${outcome} falls back to the exact target`, async () => {
    const log: string[] = [];
    const client = windowAt(current + "/sources", log);
    client.navigate = (next) => {
      log.push(next);
      if (outcome === "reject") return Promise.reject(new Error("navigation unavailable"));
      return Promise.resolve(outcome === "null" ? null : windowAt(current + "/apps", log));
    };
    const f = fixture({ clients: [client] });
    await f.click();
    assert.deepEqual(f.opened, [current + target]);
    assert.deepEqual(log, ["focus", current + target]);
  });
}

test("a rejected open falls back to an existing app window without an unhandled rejection", async () => {
  const log: string[] = [];
  const f = fixture({
    clients: [windowAt(previous + "/sources", log)],
    onOpen: () => Promise.reject(new Error("window unavailable")),
  });
  await f.click();
  assert.deepEqual(f.opened, [current + target]);
  assert.deepEqual(log, ["focus", previous + target]);
});

test("a rejected open with no available windows settles without throwing", async () => {
  const f = fixture({ onOpen: () => Promise.reject(new Error("window unavailable")) });
  await f.click();
  assert.deepEqual(f.opened, [current + target]);
});

test("two rapid taps share one config read and one open", async () => {
  const f = fixture();
  await Promise.all([f.click(), f.click()]);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.opened, [current + target]);
});
