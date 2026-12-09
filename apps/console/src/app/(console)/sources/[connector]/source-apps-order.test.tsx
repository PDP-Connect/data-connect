// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AppAccess as Registration } from "../../lib/ref-client.ts";
import { groupGrantAccessByApp } from "../../apps/app-access.ts";
import { sourceAppRecency } from "./source-app-recent.ts";
Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module("next/headers", { namedExports: { headers: async () => new Headers({ "accept-language": "en-US" }), cookies: () => ({ get: () => undefined }) } });

const NOW = Date.parse("2026-12-06T00:00:00Z");
const row = (connectionIds: string[], issued: string, lastRead: string | null = null) => ({
  in_force: true,
  connection_ids: connectionIds,
  source: { connection_id: null },
  first_issued_at: issued,
  last_read_at: lastRead,
});
const app = (name: string, hrefId: string, clientId: string, sources: ReturnType<typeof row>[]) => ({
  name,
  hrefId,
  clientIds: [clientId],
  sourceAccess: sources,
});

test("a read of another account never ranks an app on this connection's page", () => {
  // Alpha's merged row carries the newest read across both accounts, but
  // its history read names only account B; Beta read account A earlier.
  const alpha = app("Alpha", "g-alpha", "client-alpha", [row(["account-a", "account-b"], "2026-11-01T00:00:00Z", "2026-12-05T00:00:00Z")]);
  const beta = app("Beta", "g-beta", "client-beta", [row(["account-a"], "2026-11-02T00:00:00Z")]);
  const ranked = sourceAppRecency([alpha, beta], "account-a", [
    { client_id: "client-alpha", sources: [{ connection_id: "account-b", last_at: "2026-12-05T00:00:00Z" }] },
    { client_id: "client-beta", sources: [{ connection_id: "account-a", last_at: "2026-12-01T00:00:00Z" }] },
  ], NOW);
  assert.deepEqual(ranked.map(({ app: rankedApp }) => rankedApp.name), ["Beta", "Alpha"]);
});

test("equal reads and missing reads end in name, then hrefId order", () => {
  const read = "2026-12-01T00:00:00Z";
  const apps = [
    app("Beta", "g-2", "client-2", [row(["account-a"], "2026-11-01T00:00:00Z")]),
    app("Alpha", "g-9", "client-9", [row(["account-a"], "2026-11-01T00:00:00Z")]),
    app("Alpha", "g-1", "client-1", [row(["account-a"], "2026-11-01T00:00:00Z")]),
    app("Gamma", "g-3", "client-3", [row(["account-a"], "2026-11-03T00:00:00Z")]),
  ];
  const history = ["client-2", "client-9", "client-1"].map((client_id) => ({
    client_id,
    sources: [{ connection_id: "account-a", last_at: read }],
  }));
  const ranked = sourceAppRecency(apps, "account-a", history, NOW);
  assert.deepEqual(ranked.map(({ app: rankedApp }) => rankedApp.hrefId), ["g-1", "g-9", "g-2", "g-3"]);
  // No history at all: first_issued_at ranks, then the same final keys.
  const fallback = sourceAppRecency(apps, "account-a", undefined, NOW);
  assert.deepEqual(fallback.map(({ app: rankedApp }) => rankedApp.hrefId), ["g-3", "g-1", "g-9", "g-2"]);
});

const registration = (name: string, host: string, issued: string): Registration => ({
  client_id: `https://${host}/oauth/client`,
  client_name: name,
  return_host: host,
  return_host_from: "web_redirect",
  returns_to_this_computer: false,
  domain_control_verified: true,
  reads_last_7_days: 0,
  sources: [{
    source: { kind: "connector", id: "gmail", connector_id: "gmail", connection_id: "mail" },
    kinds: ["messages"],
    in_force: true,
    first_issued_at: issued,
    expires_at: null,
    stopped_at: null,
    stopped_reason: null,
    last_read_at: null,
    grant_ids: [`grant-${host}`],
    active_grant_ids: [`grant-${host}`],
    package_ids: [],
  }],
});

test("more than three apps show the first three and a row to the source-filtered list, with no fold", async () => {
  const registrations = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon"].map((name, index) =>
    registration(name, `${name.toLowerCase()}.example`, `2026-11-0${index + 1}T00:00:00Z`));
  const apps = groupGrantAccessByApp(registrations, NOW).filter((candidate) => candidate.state === "reading");
  const { SourceAppsList } = await import("./source-apps.tsx");
  const html = renderToStaticMarkup(React.createElement(SourceAppsList, { language: "en-US", apps, connectionId: "mail", lastReads: [] }));
  assert.doesNotMatch(html, /<details/);
  assert.match(html, />All 5 apps</);
  assert.doesNotMatch(html, /See all apps|apps can read this/);
  assert.match(html, /href="\/apps\?source=mail"[^>]*>(?:(?!<\/a>)[\s\S])*?>All 5 apps<\/span>/);
  assert.doesNotMatch(html, /href="\/apps"/);
  assert.equal(html.match(/href="\/apps\//g)?.length, 3);
});
