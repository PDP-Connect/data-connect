// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { JSDOM } from "jsdom";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Row } from "../components/row.tsx";

Object.assign(globalThis, { React });

const page = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");

// Round 11 (F15): every group on Settings has a heading, and no row stands alone as its own group.
test("every Settings group has a heading", () => {
  const groups = page.match(/<RowGroup[^>]*>/g) ?? [];
  assert.ok(groups.length >= 3);
  for (const tag of groups) assert.match(tag, /label=/, tag);
});

test("Notifications sits in the first group, not alone", () => {
  assert.match(page, /<RowGroup label="Access and alerts">[\s\S]*<NotificationsRow[\s\S]*<\/RowGroup>\s*(?:\{canManageServer \? \(\s*)?<RowGroup label="Updates">/);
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
  return page.split(`<RowGroup label="${label}">`)[1]?.split("</RowGroup>")[0] ?? "";
}

test("Settings places pairing under its task and keeps the pages for someone who runs a server behind one row", () => {
  assert.equal(page.includes('label="Advanced"'), false);
  assert.ok(group("Access and alerts").includes("<DesktopPairingSetting"));
  assert.ok(group("More").includes('href="/settings/for-developers" name="For developers"'));
  // None of the developer pages, nor the experimental switch, is on Settings itself.
  for (const gone of ["SCRIPT_ACCESS_LABEL", "Collectors on your devices", "Webhooks", "Sign-in apps for data sources", 'name="Server checks"', "<DeveloperModeSetting", "Tools and integrations", "Help and checks"]) {
    assert.equal(page.includes(gone), false, gone);
  }
  const updates = group("Updates");
  assert.ok(updates.includes("Data source updates"));
});

test("For developers lists every page for someone who runs a server, with one line each", () => {
  const developers = readFileSync(new URL("./for-developers/page.tsx", import.meta.url), "utf8");
  for (const href of ["/server-checks/access-for-scripts-and-tools", "/server-checks/sign-in-apps-for-data-sources", "/webhooks", "/server-checks", "/device-exporters"]) {
    assert.ok(developers.includes(`href="${href}"`), href);
  }
  assert.equal((developers.match(/<Row href=/g) ?? []).length, 5);
  assert.equal((developers.match(/second="/g) ?? []).length, 5);
  assert.ok(developers.includes("<DeveloperModeSetting />"));
});
