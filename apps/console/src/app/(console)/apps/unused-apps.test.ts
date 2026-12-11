/* biome-ignore-all lint/style/noNonNullAssertion: These fixed practice fixtures have the asserted rows and controls. */
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import type { AppAccess as Registration } from "../lib/ref-client.ts";
import { groupGrantAccessByApp } from "./app-access.ts";
import { buildAppPractice } from "./app-practice.ts";
import { removeUnusedApps, unusedApps } from "./unused-apps.ts";

test("bulk removal sends exactly unused app identities and names partial failures", async () => {
  const { apps } = buildAppPractice("five");
  apps[0]!.lastRead = new Date().toISOString();
  apps[1]!.lastRead = null;
  apps[2]!.lastRead = "2025-01-01T00:00:00Z";
  const unused = unusedApps(apps);
  assert.deepEqual(
    unused.map((app) => app.hrefId),
    [apps[1]!.hrefId, apps[2]!.hrefId]
  );
  let input: unknown;
  const result = await removeUnusedApps(unused, (value) => {
    input = value;
    return Promise.resolve({
      ok: false,
      message: "Some access could not be removed.",
      failedGrantIds: apps[2]!.grantIds,
    });
  });
  assert.deepEqual(input, { client_ids: [...apps[1]!.clientIds, ...apps[2]!.clientIds] });
  assert.deepEqual(result.failedNames, [apps[2]!.name]);
});
test("an unavailable removal reports every targeted app without including used apps", async () => {
  const apps = buildAppPractice("five").apps.slice(0, 2);
  const result = await removeUnusedApps(apps, async () => ({ ok: false, message: "Try again." }));
  assert.deepEqual(
    result.failedNames,
    apps.map((app) => app.name)
  );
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

test("removing a verified app removes every client id in it and never an unverified lookalike", async () => {
  const [template] = buildAppPractice("one").registrations as [Registration];
  const make = (client_id: string, domain_control_verified: boolean): Registration => ({
    ...template, client_id, client_name: "ChatGPT", return_host: "chatgpt.com", domain_control_verified,
    sources: template.sources.map((row) => ({ ...row, grant_ids: [`grant-${client_id}`], active_grant_ids: [`grant-${client_id}`] })),
  });
  const apps = groupGrantAccessByApp([
    make("https://chatgpt.com/oauth/a/client.json", true),
    make("cli_lookalike", false),
    make("https://chatgpt.com/oauth/b/client.json", true),
  ]);
  const verified = apps.filter((app) => app.verified);
  assert.equal(verified.length, 1);
  let input: { client_ids: string[] } | undefined;
  await removeUnusedApps(verified, async (value) => {
    input = value;
    return { ok: true, message: null };
  });
  assert.deepEqual(input?.client_ids.sort(), ["https://chatgpt.com/oauth/a/client.json", "https://chatgpt.com/oauth/b/client.json"]);
  assert.equal(apps.find((app) => !app.verified)?.clientIds.includes("cli_lookalike"), true);
});
