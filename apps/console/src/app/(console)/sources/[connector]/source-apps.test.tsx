// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AppAccess as Registration } from "../../lib/ref-client.ts";
import { groupGrantAccessByApp } from "../../apps/app-access.ts";
Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined }) } });

const grant = (id: string, issued: string): Registration["sources"][number] => ({
  source: { kind: "connector", id: "gmail", connector_id: "gmail", connection_id: "mail" },
  kinds: ["messages"],
  in_force: true,
  first_issued_at: issued,
  expires_at: null,
  stopped_at: null,
  stopped_reason: null,
  last_read_at: null,
  grant_ids: [id],
  active_grant_ids: [id],
  package_ids: [],
});
const registration = (clientId: string, patch: Partial<Registration> = {}): Registration => ({
  client_id: clientId,
  client_name: "Claude",
  return_host: "claude.ai",
  returns_to_this_computer: false,
  domain_control_verified: false,
  reads_last_7_days: 0,
  sources: [grant(`${clientId}-grant`, "2026-11-01T00:00:00Z")],
  ...patch,
});
const render = async (registrations: Registration[]) => {
  const { SourceAppsList } = await import("./source-apps.tsx");
  return renderToStaticMarkup(React.createElement(SourceAppsList, { apps: groupGrantAccessByApp(registrations), connectionId: "mail" }));
};
const rows = (html: string) => html.match(/href="\/apps\//g)?.length ?? 0;

test("two grants from one app are one row on a data source's page", async () => {
  const twoGrants = registration("https://claude.ai/client.json", {
    domain_control_verified: true,
    sources: [grant("g1", "2026-11-01T00:00:00Z"), grant("g2", "2026-11-09T00:00:00Z")],
  });
  assert.equal(rows(await render([twoGrants])), 1);
});

test("two registrations of one verified app are one row, as on the Apps page", async () => {
  const html = await render([
    registration("https://claude.ai/a.json", { domain_control_verified: true }),
    registration("https://claude.ai/b.json", { domain_control_verified: true }),
  ]);
  assert.equal(rows(html), 1);
});

test("two registrations nobody has confirmed stay two rows, and each says it is unconfirmed, as on the Apps page", async () => {
  const html = await render([registration("cli_one"), registration("cli_two")]);
  assert.equal(rows(html), 2);
  assert.equal(html.match(/couldn’t confirm who runs this app/g)?.length, 2);
});
