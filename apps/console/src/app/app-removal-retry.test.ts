// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const AS_URL = "http://as.internal";

class Redirect extends Error {
  readonly target: string;
  constructor(target: string) {
    super(`redirect ${target}`);
    this.target = target;
  }
}

mock.module("next/cache", { namedExports: { revalidatePath: () => {} } });
mock.module("next/navigation", {
  namedExports: {
    redirect: (target: string) => {
      throw new Redirect(target);
    },
  },
});
mock.module("./(console)/lib/dashboard-access.ts", {
  namedExports: { requireDashboardAccess: async () => {} },
});
mock.module("./(console)/lib/owner-token.ts", {
  namedExports: {
    referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init),
    getAsInternalUrl: () => AS_URL,
    getOwnerToken: async () => "owner-token",
  },
});
mock.module("./(console)/lib/app-config-client.ts", {
  namedExports: { readEarlyFeatures: async () => null },
});
mock.module("./(console)/lib/ref-client.ts", {
  namedExports: { listAppAccess: async () => ({ data: [] }) },
});

Object.assign(globalThis, { React });
mock.module(new URL("./(console)/components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});
mock.module(new URL("./(console)/settings/remote-access-setting.tsx", import.meta.url).href, {
  namedExports: { RemoteAccessSetting: () => null },
});
mock.module(new URL("./(console)/settings/owner-password-first-setup-actions.ts", import.meta.url).href, {
  namedExports: { requestOwnerPasswordWindowAction: async () => ({ ok: true }) },
});
mock.module(new URL("./(console)/sources/add/data-home.ts", import.meta.url).href, {
  namedExports: { dataHome: () => "server" },
});
mock.module(new URL("./(console)/connect/assistants.ts", import.meta.url).href, {
  namedExports: { namedAssistantName: () => "Assistant", selectedAssistant: () => undefined },
});
mock.module(new URL("./(console)/history/server-day.ts", import.meta.url).href, {
  namedExports: { readPersonZone: async () => "UTC" },
});
mock.module(new URL("./(console)/connect/load-connect.ts", import.meta.url).href, {
  namedExports: { loadConnect: async () => ({}) },
});
mock.module(new URL("./(console)/connect/refresh-connect.tsx", import.meta.url).href, {
  namedExports: { RefreshConnect: () => React.createElement("div", null, "connect") },
});

test("the return page tells a partial removal apart from total failure, without rendering the raw value", async () => {
  const { APP_ACCESS_REMOVAL_FAILED, APP_ACCESS_REMOVAL_PARTIAL, appAccessRemovalNotice } = await import(
    "./(console)/apps/app-action-words.ts"
  );
  assert.equal(appAccessRemovalNotice(APP_ACCESS_REMOVAL_PARTIAL), APP_ACCESS_REMOVAL_PARTIAL);
  assert.equal(appAccessRemovalNotice(APP_ACCESS_REMOVAL_FAILED), APP_ACCESS_REMOVAL_FAILED);
  assert.equal(appAccessRemovalNotice("<script>evil</script>"), APP_ACCESS_REMOVAL_FAILED);
  assert.equal(appAccessRemovalNotice(undefined), null);

  const { default: ConnectPage } = await import("./(console)/connect-an-app/page.tsx");
  const partial = renderToStaticMarkup(
    await ConnectPage({ searchParams: Promise.resolve({ remove_error: APP_ACCESS_REMOVAL_PARTIAL }) })
  );
  assert.match(partial, /Some access was removed, but some is still in place\. Try again\./);
  assert.ok(!partial.includes(APP_ACCESS_REMOVAL_FAILED), "partial removal is not reported as total failure");

  const forged = renderToStaticMarkup(
    await ConnectPage({ searchParams: Promise.resolve({ remove_error: "<script>evil</script>" }) })
  );
  assert.match(forged, /Access could not be removed\. Try again\./);
  assert.ok(!forged.includes("evil"), "the raw remove_error value is never rendered");

  const removed = renderToStaticMarkup(
    await ConnectPage({ searchParams: Promise.resolve({ access_removed: "yes" }) })
  );
  assert.match(removed, /Access removed\./);
});

test("the technical return page renders the same sanitized partial-vs-failed notice", async () => {
  const source = await readFile(new URL("./(console)/connect-an-app/technical/page.tsx", import.meta.url), "utf8");
  assert.match(source, /appAccessRemovalNotice\(params\.remove_error\)/);
});
