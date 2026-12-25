/* biome-ignore-all lint/style/noNonNullAssertion: These fixed practice fixtures have the asserted rows and controls. */
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import type { AppAccess as Registration } from "../lib/ref-client.ts";
import { groupGrantAccessByApp } from "./app-access.ts";
import { buildAppPractice } from "./app-practice.ts";
import { unusedApps } from "./unused-apps.ts";

test("only apps that have not read lately are unused", () => {
  const { apps } = buildAppPractice("five");
  apps[0]!.lastRead = new Date().toISOString();
  apps[1]!.lastRead = null;
  apps[2]!.lastRead = "2025-01-01T00:00:00Z";
  assert.deepEqual(unusedApps(apps).map((app) => app.hrefId), [apps[1]!.hrefId, apps[2]!.hrefId]);
});

test("newly allowed and unknown-age apps never enter bulk removal", () => {
  const now = Date.parse("2026-11-26T12:00:00Z");
  const base = buildAppPractice("one").apps[0]!;
  const apps = [
    { ...base, since: "2026-11-26T00:00:00Z", lastRead: null },
    { ...base, since: null, lastRead: null },
    { ...base, since: "2026-09-01T00:00:00Z", lastRead: null },
  ];
  assert.deepEqual(unusedApps(apps, now), [apps[2]]);
});

test("a joined app holds every registration in it and never a same-name app that returns elsewhere", () => {
  const [template] = buildAppPractice("one").registrations as [Registration];
  const make = (client_id: string, domain_control_verified: boolean): Registration => ({
    ...template, client_id, client_name: "ChatGPT", return_host: "chatgpt.com", domain_control_verified,
    sources: template.sources.map((row) => ({ ...row, grant_ids: [`grant-${client_id}`], active_grant_ids: [`grant-${client_id}`] })),
  });
  const apps = groupGrantAccessByApp([
    make("cli_a", false),
    { ...make("cli_lookalike", false), return_host: "lookalike.example" },
    make("cli_b", false),
  ]);
  const verified = apps.filter((app) => app.clientIds.includes("cli_a"));
  assert.equal(verified.length, 1);
  assert.deepEqual([...verified[0]!.clientIds].sort(), ["cli_a", "cli_b"]);
  assert.equal(apps.find((app) => app.clientIds.includes("cli_lookalike"))?.clientIds.includes("cli_a"), false);
});

test("an app whose earlier registration read lately is not under not read lately", () => {
  const now = Date.parse("2026-11-26T12:00:00Z");
  const base = buildAppPractice("one").apps[0]!;
  const current = { ...base, hrefId: "current", state: "reading" as const, presentationIdentity: "verified-app", since: "2026-09-01T00:00:00Z", lastRead: "2026-09-02T00:00:00Z" };
  const earlier = { ...current, hrefId: "earlier", state: "stopped" as const, lastRead: "2026-11-25T12:00:00Z" };
  assert.deepEqual(unusedApps([current], now, [current, earlier]), []);
  assert.deepEqual(unusedApps([current], now, [current, { ...earlier, lastRead: "2026-09-03T00:00:00Z" }]), [current]);
  // A registration that still reads is one the person may remove by itself: its sibling's read does not hide it.
  assert.deepEqual(unusedApps([current], now, [current, { ...earlier, state: "reading" }]), [current]);
});
