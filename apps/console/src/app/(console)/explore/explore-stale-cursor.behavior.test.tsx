// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Explore after the server refuses a page position (`invalid_cursor`).
 *
 * The person opened Explore before its date index was ready, pressed Load more after it was, and the server refused
 * the old position. Before the fix the whole Explore view failed with "Couldn’t load records." and Try again repeated
 * the same URL. Now the page redirects to the same view from the top (both cursor trails and the snapshot anchor
 * removed, every other filter and the order kept) and says so in one line.
 *
 * The refusal is built the way the console's server client builds it: `RefRequestError` over the reference server's
 * real `{ error: { code, message, type } }` envelope, thrown from the data source and carried through the real
 * assembler to the real page.
 */
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
Object.assign(globalThis, { React });
mock.module("server-only", { exports: {} });
mock.module("next/headers", { exports: { headers: async () => new Headers({ "accept-language": "en-US" }), cookies: async () => ({ get: () => undefined }) } });

class Redirected extends Error {
  constructor(readonly href: string) {
    super(`redirect to ${href}`);
  }
}
mock.module("next/navigation", { exports: { redirect: (href: string) => { throw new Redirected(href); } } });

import { describeErrorText } from "../lib/describe-error.ts";
import { ReferenceServerUnreachableError } from "../lib/reference-server-unreachable.ts";
import type { DashboardDataSource } from "@pdpp/operator-ui/lib/data-source";
import { EXPLORE_RESTARTED_MESSAGE } from "./explore-presentation.ts";

const serverEnvelope = (code: string, message: string) =>
  JSON.stringify({ error: { code, message, type: "invalid_request_error" } });
const refusal = async (code: string) => {
  const { RefRequestError } = await refClient;
  const body = serverEnvelope(code, "This page of Explore is out of date. Open Explore again to start from the top.");
  return new RefRequestError(describeErrorText(body, "failed"), 400, body);
};

const summary = {
  connection_id: "ynab-1",
  connector_display_name: "ynab",
  connector_id: "ynab",
  connector_instance_id: "ynab-1",
  display_name: "ynab-1",
  membership_state: "complete",
  streams: ["transactions"],
};
const fetched: Array<{ cursor: string | null; upcomingCursor: string | null }> = [];
let timelineFailure: Error | null = null;
const notStubbed = () => Promise.reject(new Error("not stubbed"));
const dataSource = {
  aggregateRecordsByTime: notStubbed,
  getStreamMetadata: notStubbed,
  isHybridRetrievalAdvertised: async () => false,
  isSemanticRetrievalAdvertised: async () => false,
  kind: "sandbox",
  listConnectorManifests: async () => [{ connector_id: "ynab", streams: [{ name: "transactions" }] }],
  listConnectorSummaries: async () => ({ data: [summary], has_more: false, object: "list" }),
  listExploreTimeline: async (options: { cursor?: string | null; upcomingCursor?: string | null }) => {
    fetched.push({ cursor: options.cursor ?? null, upcomingCursor: options.upcomingCursor ?? null });
    if ((options.cursor || options.upcomingCursor) && timelineFailure) throw timelineFailure;
    return { data: [], has_more: false, new_since_snapshot: 0, next_cursor: null, object: "list", snapshot_at: "2026-12-08T00:00:00Z" };
  },
} as unknown as DashboardDataSource;

mock.module(new URL("../lib/data-source.ts", import.meta.url).href, { exports: { liveDashboardDataSource: dataSource } });
mock.module(new URL("../lib/verify-session.ts", import.meta.url).href, { exports: { verifyDashboardSession: async () => undefined } });
mock.module(new URL("../lib/owner-token.ts", import.meta.url).href, {
  exports: {
    ReferenceServerUnreachableError,
    getAsInternalUrl: () => "http://as.test",
    getRsInternalUrl: () => "http://rs.test",
    withOwnerSessionCookie: async (init: RequestInit) => init,
  },
});
mock.module(new URL("../lib/rs-client.ts", import.meta.url).href, { exports: { getStreamMetadata: async () => null, listConnectorManifests: async () => [] } });
mock.module(new URL("../lib/connector-icon-map.ts", import.meta.url).href, { exports: { buildConnectorIconMap: async () => ({}) } });
mock.module(new URL("../history/server-day.ts", import.meta.url).href, { exports: { readPersonOffset: async () => 0, readPersonZone: async () => "UTC" } });
mock.module(new URL("../history/day-cut-client.tsx", import.meta.url).href, { exports: { DayCut: () => null } });
mock.module(new URL("../components/recordroom-shell-with-palette.tsx", import.meta.url).href, { exports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) } });
mock.module(new URL("../components/server-unreachable.tsx", import.meta.url).href, { exports: { ServerUnreachable: () => null } });
mock.module(new URL("../components/page-kinds.tsx", import.meta.url).href, { exports: { ListPage: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) } });
mock.module(new URL("./explore-canvas.tsx", import.meta.url).href, { exports: { ExploreCanvas: () => null } });
mock.module(new URL("./explore-clock.tsx", import.meta.url).href, { exports: { ExploreClock: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) } });

// Loaded only after every mock above is registered: ref-client imports server-only and the owner-token module.
const refClient = import("../lib/ref-client.ts");
const page = import("./page.tsx");

async function open(searchParams: Record<string, string | string[]>) {
  const { default: Page } = await page;
  return Page({ searchParams: Promise.resolve(searchParams) });
}

async function redirectedTo(searchParams: Record<string, string | string[]>): Promise<URL> {
  try {
    await open(searchParams);
  } catch (error) {
    if (error instanceof Redirected) return new URL(error.href, "http://console.test");
    throw error;
  }
  assert.fail("expected the page to restart Explore");
}

function find(node: unknown, match: (props: Record<string, unknown>) => boolean): Record<string, unknown> | null {
  if (!node || typeof node !== "object") return null;
  const element = node as { props?: Record<string, unknown> };
  if (element.props && match(element.props)) return element.props;
  const children = element.props?.children;
  for (const child of Array.isArray(children) ? children : [children]) {
    const found = find(child, match);
    if (found) return found;
  }
  return null;
}

const stalePosition = {
  anchor: "2026-12-07T00:00:00Z",
  cursors: "ecr1_one,ecr1_two",
  q: "",
  ucursors: "ecr1_up",
};

test("a refused feed position restarts the same view from the top, keeping filters and order", async () => {
  timelineFailure = await refusal("invalid_cursor");
  const url = await redirectedTo({
    ...stalePosition,
    connection: ["ynab-1", "other-1"],
    order: "oldest",
    since: "2026-11-01",
    stream: "transactions",
    until: "2026-12-01",
    xconnection: "skip-1",
  });
  assert.equal(url.pathname, "/explore");
  assert.equal(url.searchParams.has("cursors"), false, "the feed trail is gone");
  assert.equal(url.searchParams.has("ucursors"), false, "the Upcoming trail is gone");
  assert.equal(url.searchParams.has("anchor"), false, "the snapshot anchor is gone");
  assert.deepEqual(url.searchParams.getAll("connection"), ["ynab-1", "other-1"]);
  assert.equal(url.searchParams.get("order"), "oldest");
  assert.equal(url.searchParams.get("since"), "2026-11-01");
  assert.equal(url.searchParams.get("until"), "2026-12-01");
  assert.equal(url.searchParams.get("stream"), "transactions");
  assert.equal(url.searchParams.get("xconnection"), "skip-1");
  assert.equal(url.searchParams.get("restarted"), "1");
});

test("a refused Upcoming position alone restarts it the same way", async () => {
  timelineFailure = await refusal("invalid_cursor");
  const url = await redirectedTo({ anchor: "2026-12-07T00:00:00Z", ucursors: "ecr1_up" });
  assert.equal(url.searchParams.has("ucursors"), false);
  assert.equal(url.searchParams.get("restarted"), "1");
});

test("the restarted page loads from the top and says why in one plain line", async () => {
  timelineFailure = await refusal("invalid_cursor");
  fetched.length = 0;
  const result = await open({ order: "oldest", restarted: "1" });
  assert.deepEqual(fetched.map((read) => read.cursor), [null], "no old position is sent");
  const canvas = find(result, (props) => "data" in props && "order" in props);
  assert.ok(canvas, "the Explore canvas was rendered");
  const warnings = (canvas.data as { warnings: Array<{ message: string }> }).warnings;
  assert.deepEqual(warnings.map((warning) => warning.message), [EXPLORE_RESTARTED_MESSAGE]);
  assert.equal(EXPLORE_RESTARTED_MESSAGE, "Explore restarted from the top because it was updated.");
  assert.doesNotMatch(EXPLORE_RESTARTED_MESSAGE, /reload|cursor|snapshot|index|placement/i);
});

test("a page that was not restarted shows no restart line", async () => {
  timelineFailure = null;
  const result = await open({});
  const canvas = find(result, (props) => "data" in props && "order" in props);
  assert.deepEqual((canvas?.data as { warnings: unknown[] }).warnings, []);
});

test("other failures still surface as failures", async () => {
  const { RefRequestError } = await refClient;
  timelineFailure = new RefRequestError("boom", 500, serverEnvelope("internal_error", "boom"));
  await assert.rejects(open(stalePosition), (error: Error) => error instanceof RefRequestError);
});

test("a refusal when the URL holds no position is shown, not redirected in a loop", async () => {
  // The data source refuses even a first load (it never would for a cursor it was not sent; this pins the guard).
  const { RefRequestError } = await refClient;
  timelineFailure = null;
  const refused = await refusal("invalid_cursor");
  Object.assign(dataSource as object, { listExploreTimeline: async () => { throw refused; } });
  await assert.rejects(open({}), (error: Error) => error instanceof RefRequestError);
});
