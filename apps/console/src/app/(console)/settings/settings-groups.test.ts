// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { Row } from "../components/row.tsx";
import type { OwnerSessionInventory } from "./owner-sessions-data.ts";

Object.assign(globalThis, { React });

const inventory: OwnerSessionInventory = { enabled: true, isAdmin: true, bearers: [], sessions: [] };
const unused = async () => { throw Error("not used on this page"); };
mock.module("server-only", { namedExports: {} });
mock.module("next/navigation", { namedExports: { useRouter: () => ({ refresh() {} }), usePathname: () => "/settings", useSearchParams: () => new URLSearchParams() } });
mock.module(new URL("../components/recordroom-shell-with-palette.tsx", import.meta.url).href, { namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("main", null, children) } });
mock.module(new URL("../lib/owner-credential-client.ts", import.meta.url).href, { namedExports: { hasValidDesktopWindowProofCookie: async () => false } });
mock.module(new URL("../history/server-day.ts", import.meta.url).href, { namedExports: { readPersonLanguage: async () => "en-US" } });
mock.module(new URL("./settings-summary-data.ts", import.meta.url).href, { namedExports: { loadSettingsSummary: async () => ({ tokens: 0, collectors: 0, webhooks: 0, updates: 0, publicAddress: null }) } });
mock.module(new URL("./owner-password-data.ts", import.meta.url).href, { namedExports: {
  loadOwnerPasswordSet: async () => true,
  loadOwnerPasswordSource: async () => "app",
  loadOwnerPasswordState: async () => ({ source: "app", isAdmin: inventory.isAdmin, severalPeople: false }),
} });
mock.module(new URL("./owner-sessions-data.ts", import.meta.url).href, { namedExports: { loadOwnerSessionInventory: async () => inventory } });
mock.module(new URL("./desktop-pairing-actions.ts", import.meta.url).href, { namedExports: { createDesktopPairingAction: unused } });
mock.module(new URL("./reachability-client.ts", import.meta.url).href, { namedExports: { requestReachability: unused } });

const page = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");

// Round 11 (F15): every group on Settings has a heading, and no row stands alone as its own group.
test("every Settings group has a heading", () => {
  const groups = page.match(/<RowGroup[^>]*>/g) ?? [];
  assert.ok(groups.length >= 2);
  for (const tag of groups) assert.match(tag, /label=/, tag);
});

// Drawn, not read from the source: the admin and an invited person each see Notifications in the first group, beside other rows.
test("Notifications sits in the first group, not alone", async () => {
  for (const isAdmin of [true, false]) {
    const groups = await drawnSettingsGroups(isAdmin);
    const [first] = groups;
    assert.equal(first?.label, "Your account", `isAdmin=${isAdmin}`);
    assert.ok(first?.rows.includes("Notifications"), `isAdmin=${isAdmin}: ${first?.rows.join(" | ")}`);
    assert.ok((first?.rows.length ?? 0) > 1, `isAdmin=${isAdmin}: Notifications is not alone`);
    assert.equal(groups.filter((group) => group.rows.includes("Notifications")).length, 1);
  }
});

/** Settings as drawn for a signed-in admin or invited person: each group's heading and its rows' names. */
async function drawnSettingsGroups(isAdmin: boolean): Promise<{ label: string; rows: string[] }[]> {
  inventory.isAdmin = isAdmin;
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/settings" });
  Object.assign(globalThis, { window: dom.window, self: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, HTMLButtonElement: dom.window.HTMLButtonElement });
  const container = dom.window.document.querySelector("#root");
  assert.ok(container);
  const root = createRoot(container);
  try {
    const { default: SettingsPage } = await import("./page.tsx");
    await act(async () => root.render(await SettingsPage({})));
    return [...container.querySelectorAll("section.rr-g-group")].map((section) => ({
      label: section.querySelector(".rr-g-group__label")?.textContent ?? "",
      rows: [...section.querySelectorAll(".rr-g-row__name")].map((name) => name.textContent ?? ""),
    }));
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
}

// Drawn, not read from the source: People is a row of the Server group, with How people sign in and Storage, for the
// person who runs the server, and no row of any other group; an invited person has neither the group nor the row.
test("People is in the Server group with How people sign in and Storage", async () => {
  const admin = await drawnSettingsGroups(true);
  const server = admin.find((group) => group.label === "This server");
  assert.deepEqual(server?.rows.slice(0, 5), ["People", "How people sign in", "Remote access", "Storage", "Data source updates"]);
  assert.deepEqual(admin.filter((group) => group.rows.includes("People")).map((group) => group.label), ["This server"]);
  assert.equal(admin.filter((group) => group.rows.includes("For developers")).length, 1);
  const invited = await drawnSettingsGroups(false);
  assert.equal(invited.some((group) => group.rows.includes("People")), false);
  assert.equal(invited.some((group) => group.label === "This server"), false);
});

// GRAMMAR.md 3: a row's status is its one second line, under the name, at every width.
test("a row's status goes under its label", () => {
  for (const timeInDetails of [false, true]) {
    const markup = renderToStaticMarkup(React.createElement(Row, { name: "Example setting", second: "Its current status", time: "3 records", timeInDetails }));
    const { document } = new JSDOM(markup).window;
    const row = document.querySelector(".rr-g-row");
    const label = row?.querySelector(".rr-g-row__text > .rr-g-row__name");
    assert.equal(label?.textContent, "Example setting");
    const beneath = label?.nextElementSibling;
    const status = timeInDetails ? beneath?.firstElementChild : beneath;
    assert.ok(status, "status exists beneath the label");
    assert.ok(status.matches(".rr-g-row__second"), "status follows the label in the same text group");
    assert.equal(status.textContent, "Its current status");
    const count = row?.querySelector(".rr-g-row__time");
    assert.equal(row?.querySelectorAll(".rr-g-row__time").length, 1);
    assert.equal(count?.textContent, "3 records");
    if (timeInDetails) {
      assert.ok(beneath?.matches(".rr-g-row__details"));
      assert.equal(status.nextElementSibling, count?.parentElement);
      assert.ok(row?.hasAttribute("data-time-flow"));
    } else {
      assert.equal(count?.parentElement?.parentElement, row);
      assert.equal(row?.querySelector(".rr-g-row__details"), null);
      assert.equal(row?.hasAttribute("data-time-flow"), false);
    }
  }
});

function group(label: string) {
  return page.split(new RegExp(`<RowGroup label="${label}"[^>]*>`))[1]?.split("</RowGroup>")[0] ?? "";
}

test("Settings places This computer and Recovery code under This server and one row for developers under Your account", () => {
  assert.equal(page.includes('label="Advanced"'), false);
  assert.ok(group("This server").includes("ThisComputerRow"));
  assert.ok(group("This server").includes('href="/settings/recovery-code"'));
  assert.ok(group("This server").includes('href="/settings/data-source-updates"'));
  assert.ok(group("Your account").includes('href="/settings/for-developers"'));
  for (const href of ["/server-checks/access-for-scripts-and-tools", "/webhooks", "/device-exporters", "/apps/request"]) {
    assert.equal(page.includes(`href="${href}"`), false, href);
  }
  assert.equal(page.includes("<DeveloperModeSetting"), false);
  assert.match(page, /<EarlyFeatureRows canManage=/);
});

test("For developers lists every page for someone who runs a server, with one line each", () => {
  const developers = readFileSync(new URL("./for-developers/page.tsx", import.meta.url), "utf8");
  assert.equal(developers.includes('href="/settings/troubleshooting"'), false);
  for (const href of ["/server-checks/access-for-scripts-and-tools", "/server-checks/sign-in-apps-for-data-sources", "/webhooks", "/apps/request", "/device-exporters"]) {
    assert.ok(developers.includes(`href="${href}"`), href);
  }
  assert.equal((developers.match(/<Row href=/g) ?? []).length, 5);
  assert.equal((developers.match(/second="/g) ?? []).length, 5);
  assert.match(developers, /^ *<Row href="\/device-exporters" name="Collectors on your devices" /m, "always listed");
  assert.ok(developers.includes('href="/settings#early-features"'));
});
