// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const oldAddress = "https://previous.example";
const currentAddress = "https://current.example";
const worker = readFileSync(new URL("../../public/pdpp-dashboard-sw.js", import.meta.url), "utf8");

async function click(url: string, configured: unknown, status = 200) {
  let opened: string | undefined;
  let pending: Promise<unknown> | undefined;
  const handlers = new Map<string, (event: unknown) => unknown>();
  const requested: string[] = [];
  runInNewContext(worker, {
    AbortSignal,
    URL,
    fetch: (path: string) => {
      requested.push(path);
      return Promise.resolve(Response.json({ current_web_origin: configured }, { status }));
    },
    self: {
      addEventListener: (name: string, listener: (event: unknown) => unknown) => handlers.set(name, listener),
      clients: {
        matchAll: () => Promise.resolve([]),
        openWindow: (target: string) => {
          opened = target;
          return Promise.resolve();
        },
      },
      location: { origin: oldAddress },
    },
  });
  handlers.get("notificationclick")?.({
    notification: { close() {}, data: { current_web_origin: "https://payload.example", url } },
    waitUntil: (promise: Promise<unknown>) => {
      pending = promise;
    },
  });
  assert.ok(pending);
  await pending;
  return { opened, requested };
}

test("notification click follows a path on the address fetched from its own server", async () => {
  assert.deepEqual(await click("/sync-history?run=2#latest", currentAddress), {
    opened: `${currentAddress}/sync-history?run=2#latest`,
    requested: [`${oldAddress}/_ref/web-push/config`],
  });
});

test("notification payload cannot choose the origin or an absolute path", async () => {
  const outcome = await click("https://payload.example/notifications", currentAddress);
  assert.equal(outcome.opened, `${currentAddress}/sync-history`);
});

test("missing, untrusted or inaccessible configuration stays on the worker origin", async () => {
  const variants = [
    click("/notifications", null),
    click("/notifications", "http://current.example"),
    click("/notifications", "https://current.example/other"),
    click("/notifications", currentAddress, 401),
  ];
  for (const outcome of await Promise.all(variants)) {
    assert.equal(outcome.opened, `${oldAddress}/notifications`);
  }
});
