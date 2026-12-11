// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as React from "react";
import type { ReactElement } from "react";

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers({ host: "localhost" }) } });

/**
 * Risk: the Data sources page checked who may change the install for its banner only, so a person who may not saw
 * "Update" on a stopped row whose link ends at a page that hides it (Dot, #1458). The page reads the permission once and
 * the rows obey it; a permission the page could not read is no permission.
 */
let mayChange: boolean | "unread" = true;
mock.module("../settings/owner-sessions-data.ts", { namedExports: { personMayChangeInstall: async () => mayChange === true } });
mock.module("../sources/update-ready-for.ts", { namedExports: { readUpdateReadyFor: async () => () => true } });
mock.module("../sources/add/add-source-catalog-read.ts", { namedExports: { readAddSourceCatalog: async () => ({ catalog: [], existingConnectionCounts: {}, lifecycleFor: () => null }) } });
mock.module("../history/server-day.ts", { namedExports: { readPersonLanguage: async () => "en-US", readPersonOffset: async () => 0, readPersonZone: async () => "UTC" } });
mock.module("../lib/rs-client.ts", { namedExports: { listConnectorManifests: async () => [] } });
mock.module("../lib/connector-icon-map.ts", { namedExports: { buildConnectorIconMap: async () => ({}) } });

/** A connected data source whose newest sync stopped on a reason only an update fixes. */
async function stoppedNeedingUpdate() {
  const { buildSourcesDemoSummaries } = await import("../sources/sources-demo-data.ts");
  const summary = buildSourcesDemoSummaries("healthy").find((candidate) => candidate.source_kind === "account" || candidate.source_kind === undefined) ?? buildSourcesDemoSummaries("healthy")[0]!;
  const connector_error = { code: "selector_broke", message: "selector missing", origin: null, retryable: false, recovery_hint: { action: "update_selector" } };
  return { ...summary, last_run: { ...summary.last_run!, status: "failed", failure_reason: null, terminal_reason: "connector_reported_failed", trigger_kind: "scheduled", connector_error } };
}

function findProps(node: unknown, has: string): Record<string, unknown> | null {
  if (!node || typeof node !== "object") return null;
  const element = node as ReactElement<Record<string, unknown>>;
  if (element.props && has in element.props) return element.props;
  const children = element.props?.children;
  for (const child of Array.isArray(children) ? children : [children]) {
    const found = findProps(child, has);
    if (found) return found;
  }
  return null;
}

async function rows(permission: boolean | "unread") {
  mayChange = permission;
  const { liveDashboardDataSource } = await import("../lib/data-source.ts");
  const { default: DataSourcesPage } = await import("./page.tsx");
  const stopped = await stoppedNeedingUpdate();
  (liveDashboardDataSource as { listConnectorSummaries: unknown }).listConnectorSummaries = async () => ({ object: "list", data: [stopped], has_more: false });
  const tree = await DataSourcesPage({ searchParams: Promise.resolve({}) });
  const props = findProps(tree, "instances");
  assert.ok(props, `the page hands its rows to the list: ${JSON.stringify(tree, (key, value) => key === "_owner" || key === "_store" ? undefined : typeof value === "function" || (key === "type" && typeof value === "object") ? "fn" : value)?.slice(0, 600)}`);
  const [instance] = props.instances as { statusWords: { needsYou: boolean; action: { label: string } | null; words: string } }[];
  assert.ok(instance);
  return instance.statusWords;
}

test("the Data sources list offers Update to a person who may change the install, and never to one who may not or whose permission was not read", async () => {
  const admin = await rows(true);
  assert.equal(admin.action?.label, "Update");
  assert.equal(admin.needsYou, true);
  for (const permission of [false, "unread"] as const) {
    const member = await rows(permission);
    assert.equal(member.action, null, `no Update when the permission is ${String(permission)}`);
    assert.equal(member.needsYou, false);
    assert.match(member.words, /Ask an admin to update it\./);
  }
});
