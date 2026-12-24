// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import * as navigation from "next/navigation";
import * as React from "react";
import { act, createElement } from "react";
import { installed } from "../../sources/add/add-flow-fixtures.ts";
import { buildPackageRows } from "./package-rows-model.ts";

const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost" });
Object.assign(globalThis, { React, document: dom.window.document, window: dom.window, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });
const asked: Array<[string, string]> = [];
/** Connectors whose queued row ends failed, with the reason the server gave. */
const failing = new Map<string, string>();
mock.module("server-only", { namedExports: {} });
mock.module("next/navigation", { namedExports: { ...navigation, useRouter: () => ({ refresh() {}, replace() {}, push() {} }) } });
mock.module(new URL("../../sources/add/connector-install-actions.ts", import.meta.url).href, {
  namedExports: {
    uninstallConnectorAction: async () => ({ ok: true }),
    updateConnectorAction: async (connectorId: string, digest: string) => {
      asked.push([connectorId, digest]);
      return { ok: true, version: "9.9.9" };
    },
    // Update all runs on the server: the table sends each row with the release it shows, the server runs them.
    startConnectorUpdateBatchAction: async (targets: readonly { connector_id: string; digest?: string }[]) => {
      for (const { connector_id, digest } of targets) asked.push([connector_id, digest ?? ""]);
      return { ok: true, batch: { id: "batch", rows: targets.map(({ connector_id, digest }) => failing.has(connector_id)
        ? { connector_id, digest, reason: failing.get(connector_id), status: "failed" }
        : { connector_id, digest, status: "done" }) } };
    },
    readConnectorUpdateBatchAction: async () => ({ ok: true, batch: null }),
  },
});
const table = import("./package-table.tsx");

const entry = (key: string) => ({ connectorKey: key, displayName: key.toUpperCase(), icon: null }) as never;
const withUpdate = (key: string, digest: string, version: string) => ({
  ...installed(key),
  catalog: { bindings: {}, connector_id: key, connector_key: key, digest, latest: true, version } as never,
});
const lifecycles = { chase: withUpdate("chase", "sha256:bbbb", "1.3.0"), ynab: withUpdate("ynab", "sha256:cccc", "2.0.0") };
const rows = buildPackageRows({
  catalog: [entry("chase"), entry("ynab")],
  autoUpdate: { connectors: new Map(), enabled: false },
  existingConnectionCounts: {},
  lifecycleFor: (e: { connectorKey: string }) => lifecycles[e.connectorKey as keyof typeof lifecycles],
} as never);

async function mounted(run: (container: HTMLElement) => Promise<void>) {
  const { PackageTable } = await table;
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(PackageTable, { initialBatch: null, rows })));
    await run(container);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}
const press = (container: HTMLElement, label: string) =>
  act(async () => [...container.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === label || b.textContent === label)?.click());

test("one row's Update asks for the release that row shows", async () => {
  asked.length = 0;
  assert.equal(rows.length, 2);
  await mounted(async (container) => {
    await press(container, "Update CHASE");
    assert.deepEqual(asked, [["chase", "sha256:bbbb"]]);
  });
});

test("Update all asks for each row's own release", async () => {
  asked.length = 0;
  await mounted(async (container) => {
    await press(container, "Update all");
    assert.deepEqual(asked, [["chase", "sha256:bbbb"], ["ynab", "sha256:cccc"]]);
  });
});

test("a row that Update all skipped for a running sync says so and offers another try", async () => {
  asked.length = 0;
  failing.set("chase", "sync_running");
  try {
    await mounted(async (container) => {
      await press(container, "Update all");
      assert.match(container.textContent ?? "", /A sync of CHASE was running, so nothing was updated\. Try again when it ends\./u);
      assert.doesNotMatch(container.textContent ?? "", /Check the installed version/u, "not the unknown-failure advice");
    });
  } finally {
    failing.clear();
  }
});

test("a row that Update all could not download because of the network says what was refused", async () => {
  asked.length = 0;
  failing.set("chase", "download_address_refused");
  try {
    await mounted(async (container) => {
      await press(container, "Update all");
      assert.match(container.textContent ?? "", /your network points ghcr\.io to an address that isn’t public/u);
    });
  } finally {
    failing.clear();
  }
});
