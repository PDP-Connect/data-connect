// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { mock, test } from "node:test";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { PackageRow } from "../settings/packages/package-rows-model.ts";

let uninstallResult: { ok: boolean; message?: string } = { message: "Connector still has sources.", ok: false };
let uninstallCalls = 0;
let refreshCalls = 0;
let confirmResult = false;
let updateCalls = 0;
const attempts: string[] = [];
let failMail = false;

const components = (async () => {
  Object.assign(globalThis, { React });
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost" });
  Object.assign(globalThis, {
    document: dom.window.document,
    Event: dom.window.Event,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
    MouseEvent: dom.window.MouseEvent,
    Node: dom.window.Node,
    self: dom.window,
    window: dom.window,
  });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });
  dom.window.confirm = () => confirmResult;
  mock.module("next/navigation", {
    namedExports: {
      usePathname: () => "/data-sources",
      redirect: () => {},
      useRouter: () => ({ refresh: () => refreshCalls++ }),
    },
  });
  mock.module("next/cache", {
    namedExports: { revalidatePath: () => {} },
  });
  mock.module(new URL("../lib/dashboard-access.ts", import.meta.url).href, {
    namedExports: { requireDashboardAccess: async () => {} },
  });
  mock.module(new URL("../lib/connection-control-result.ts", import.meta.url).href, {
    namedExports: { profilePurgeSentence: () => "" },
  });
  mock.module(new URL("../lib/delete-connection-with-run-cancel.ts", import.meta.url).href, {
    namedExports: { deleteConnectionWithRunCancel: async () => ({ status: "deleted" }) },
  });
  mock.module(new URL("../lib/operator-runs.ts", import.meta.url).href, {
    namedExports: {
      cancelRun: async () => ({}),
      deleteConnection: async () => ({}),
      deleteConnectionSchedule: async () => ({}),
      deleteConnectorSchedule: async () => ({}),
      pauseConnection: async () => ({}),
      pauseConnectionSchedule: async () => ({}),
      pauseConnectorSchedule: async () => ({}),
      purgeConnectionBrowserProfile: async () => ({}),
      reactivateConnection: async () => ({}),
      resumeConnection: async () => ({}),
      resumeConnectionSchedule: async () => ({}),
      resumeConnectorSchedule: async () => ({}),
      revokeConnection: async () => ({}),
      runConnectorNow: async () => ({}),
      saveConnectionSchedule: async () => ({}),
      saveConnectorSchedule: async () => ({}),
      setConnectionDisplayName: async () => ({}),
    },
  });
  mock.module(new URL("./add/connector-install-actions.ts", import.meta.url).href, {
    namedExports: {
      installConnectorAction: async () => ({ ok: true }),
      uninstallConnectorAction: async () => {
        uninstallCalls += 1;
        return uninstallResult;
      },
      updateConnectorAction: async (connectorId: string) => {
        updateCalls += 1;
        attempts.push(connectorId);
        if (connectorId === "mail" && failMail) return { ok: false, reason: "registry", message: "raw details" };
        if (connectorId === "chatgpt") return { ok: false, reason: "source_identity", message: "raw details" };
        if (connectorId === "amazon") return { ok: false, reason: "source_collision", message: "raw details" };
        if (connectorId === "gmail") return { ok: false, reason: "unknown", message: "raw details" };
        return { ok: true, version: "2.1.0" };
      },
    },
  });
  // A server action: under Next.js the client imports only its reference, so the test stands it in too.
  mock.module(new URL("./add/approve-offered-connector-update.ts", import.meta.url).href, {
    namedExports: { approveOfferedConnectorUpdate: async () => ({ ok: true }) },
  });
  const { PackageTable } = await import("../settings/packages/package-table.tsx");
  return { PackageTable, dom };
})();

async function mounted<T>(element: ReturnType<typeof createElement>, run: (container: HTMLElement) => Promise<T>) {
  const { dom } = await components;
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(element));
    return await run(container);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}

function button(container: HTMLElement, label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
  assert.ok(found, `expected button: ${label}`);
  return found;
}

const row: PackageRow = {
  autoUpdateKnown: true,
  failedLine: null,
  held: null,
  needsYou: false,
  skippedLine: null,
  updatedLine: null,
  canUninstall: true,
  upToDate: false,
  canUpdate: false,
  connectorId: "github",
  connectorKey: "github",
  displayName: "GitHub",
  icon: null,
  uninstallBlock: null,
  updateBlock: null,
  updateTo: null,
  version: "1.0.0",
};

// Design "Data source packages": Uninstall asks first, a refusal shows plain copy with the server's words one step away.
test("package table confirms uninstall and displays refusal or success without optimistic removal", async () => {
  const { PackageTable } = await components;
  uninstallCalls = 0;
  refreshCalls = 0;
  confirmResult = false;
  await mounted(createElement(PackageTable, { rows: [row] }), async (container) => {
    const detailsButton = container.querySelector<HTMLButtonElement>('button[data-row="package"]');
    assert.equal(detailsButton?.getAttribute("aria-expanded"), "false");
    assert.doesNotMatch(container.textContent ?? "", /Uninstall/);
    await act(async () => detailsButton?.click());
    assert.equal(detailsButton?.getAttribute("aria-expanded"), "true");
    assert.match(container.textContent ?? "", /Uninstalling keeps your records/);
    const uninstall = button(container, "Uninstall");
    await act(async () => uninstall.click());
    assert.equal(uninstallCalls, 0);

    confirmResult = true;
    uninstallResult = { message: "Connector still has sources.", ok: false };
    await act(async () => uninstall.click());
    assert.equal(uninstallCalls, 1);
    assert.match(container.querySelector('[role="alert"]')?.textContent ?? "", /Couldn't uninstall GitHub\./);
    assert.doesNotMatch(container.textContent ?? "", /Connector still has sources/);
    assert.ok(container.querySelector('[data-testid="package-row-github"]'));

    uninstallResult = { ok: true };
    await act(async () => uninstall.click());
    assert.equal(uninstallCalls, 2);
    assert.equal(refreshCalls, 1);
  });
});

test("package table offers Update only when a newer version exists, and it calls the update action", async () => {
  const { PackageTable } = await components;
  updateCalls = 0;
  await mounted(createElement(PackageTable, { rows: [{ ...row, canUpdate: true, updateTo: "2.0.0" }] }), async (container) => {
    const detailsButton = container.querySelector<HTMLButtonElement>('button[data-row="package"]');
    assert.ok(detailsButton);
    assert.equal(detailsButton.getAttribute("aria-expanded"), "false");
    assert.equal(container.querySelector('button[aria-label="Uninstall GitHub"]'), null);
    await act(async () => detailsButton.click());
    assert.ok(button(container, "Uninstall"));
    await act(async () => detailsButton.click());
    assert.equal(container.querySelector('button[aria-label="Uninstall GitHub"]'), null);
    await act(async () => button(container, "Update").click());
    assert.equal(updateCalls, 1);
  });
  await mounted(createElement(PackageTable, { rows: [row] }), async (container) => {
    assert.equal([...container.querySelectorAll("button")].some((item) => item.textContent?.trim() === "Update"), false);
  });
  const blocked = { ...row, canUninstall: false, uninstallBlock: "Can't uninstall while 2 accounts use it." };
  await mounted(createElement(PackageTable, { rows: [blocked] }), async (container) => {
    const detailsButton = container.querySelector<HTMLButtonElement>('button[data-row="package"]');
    assert.equal(detailsButton?.getAttribute("aria-expanded"), "false");
    assert.doesNotMatch(container.textContent ?? "", /Can't uninstall/);
    await act(async () => detailsButton?.click());
    assert.equal(detailsButton?.getAttribute("aria-expanded"), "true");
    assert.match(container.textContent ?? "", /Can't uninstall while 2 accounts use it\./);
    assert.equal(container.querySelector('button[aria-label="Uninstall GitHub"]'), null);
  });
});


test("Update all retains success and retries only the failed service", async () => {
  const { PackageTable } = await components;
  attempts.length = 0;
  failMail = true;
  const updating = { ...row, canUninstall: false, canUpdate: true, updateTo: "2.0.0" };
  const mail = { ...updating, connectorId: "mail", connectorKey: "mail", displayName: "Mail" };
  await mounted(createElement(PackageTable, { rows: [updating, mail] }), async (container) => {
    await act(async () => button(container, "Update all").click());
    const github = container.querySelector('[data-testid="package-row-github"]');
    const mailRow = container.querySelector<HTMLElement>('[data-testid="package-row-mail"]');
    assert.ok(mailRow);
    assert.deepEqual(attempts, ["github", "mail"]);
    assert.match(github?.textContent ?? "", /2\.1\.0.*Updated GitHub\./);
    assert.match(mailRow.textContent ?? "", /1\.0\.0 → 2\.0\.0.*Couldn't update Mail\./);
    assert.ok(mailRow.querySelector('a[href="/server-checks"]'));
    assert.doesNotMatch(mailRow.textContent ?? "", /raw details/);

    failMail = false;
    await act(async () => button(mailRow, "Retry update").click());
    assert.deepEqual(attempts, ["github", "mail", "mail"]);
    assert.match(github?.textContent ?? "", /Updated GitHub\./);
    assert.match(mailRow.textContent ?? "", /2\.1\.0.*Updated Mail\./);
  });
});

const UPDATE_REFUSAL_WORDS = [
  {
    row: { connectorId: "chatgpt", displayName: "ChatGPT", updateTo: "0.3.21", version: "0.3.1" },
    words: /Couldn't update ChatGPT\. It was set up in an older way that this update can't replace yet\. Nothing changed: your data and syncs are as they were\./,
    notWords: /safely replace/,
  },
  {
    row: { connectorId: "amazon", displayName: "Amazon", updateTo: "0.2.31", version: "0.2.15" },
    words: /Couldn't update Amazon\. This update can't safely replace its current setup\. Nothing changed: your data and syncs are as they were\./,
    notWords: /older way/,
  },
];
for (const { row: refused, words, notWords } of UPDATE_REFUSAL_WORDS) {
  test(`an update the source's identity refuses (${refused.displayName}) says nothing changed and offers no retry`, async () => {
    const { PackageTable } = await components;
    attempts.length = 0;
    const target = { ...row, canUninstall: false, canUpdate: true, connectorKey: refused.connectorId, ...refused };
    await mounted(createElement(PackageTable, { rows: [target] }), async (container) => {
      await act(async () => button(container, "Update").click());
      const refusedRow = container.querySelector<HTMLElement>(`[data-testid="package-row-${refused.connectorId}"]`);
      assert.ok(refusedRow);
      assert.deepEqual(attempts, [refused.connectorId]);
      assert.match(refusedRow.textContent ?? "", words);
      assert.doesNotMatch(refusedRow.textContent ?? "", notWords);
      assert.ok(refusedRow.querySelector('a[href="/server-checks"]'));
      assert.equal([...refusedRow.querySelectorAll("button")].some((item) => /Retry update|^Update$/.test(item.textContent?.trim() ?? "")), false);
      assert.doesNotMatch(refusedRow.textContent ?? "", /raw details|couldn't determine/);
    });
  });
}

test("an update refused for an unrecognised reason claims nothing changed and keeps Retry", async () => {
  const { PackageTable } = await components;
  attempts.length = 0;
  const target = { ...row, canUninstall: false, canUpdate: true, connectorId: "gmail", connectorKey: "gmail", displayName: "Gmail", updateTo: "0.2.33", version: "0.2.21" };
  await mounted(createElement(PackageTable, { rows: [target] }), async (container) => {
    await act(async () => button(container, "Update").click());
    const gmail = container.querySelector<HTMLElement>('[data-testid="package-row-gmail"]');
    assert.ok(gmail);
    assert.match(gmail.textContent ?? "", /Couldn't update Gmail\. DataConnect couldn't determine what went wrong\./);
    assert.doesNotMatch(gmail.textContent ?? "", /Nothing changed|older way|safely replace|raw details/);
    assert.ok(gmail.querySelector('a[href="/server-checks"]'));
    assert.ok(button(gmail, "Retry update"));
  });
});
