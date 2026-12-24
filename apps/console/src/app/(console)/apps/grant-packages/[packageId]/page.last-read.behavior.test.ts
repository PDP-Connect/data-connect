// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Risk: the package page read only the first 50 grants of a client to find the
// app's name and its last read, so a client with more grants showed "Not
// available" next to reads that had happened. Oracle: what the page renders when
// the package's grant is the 55th of 60 the client holds.

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module("next/headers", {
  namedExports: {
    headers: async () => new Headers({ "accept-language": "en-US" }),
    cookies: async () => ({ get: () => undefined }),
  },
});
mock.module(new URL("../../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});
mock.module(new URL("../../load-grant-connector-manifests.ts", import.meta.url).href, {
  namedExports: { loadGrantConnectorManifests: async () => ({ manifests: [], unavailable: false }) },
});
mock.module(new URL("../../load-source-names.ts", import.meta.url).href, {
  namedExports: { loadSourceNames: async () => new Map() },
});
let developerMode = true;
mock.module(new URL("../../developer-mode-gate.tsx", import.meta.url).href, {
  namedExports: { DeveloperModeGate: ({ children }: { children: React.ReactNode }) =>
    developerMode ? React.createElement(React.Fragment, null, children) : null },
});

const NOW = Date.now();
const grants = Array.from({ length: 60 }, (_, index) => ({
  client: { client_id: "client_1", client_name: index === 54 ? "Notes app" : null, registration_mode: null },
  client_id: "client_1",
  grant_id: `grant_${index}`,
  last_at: index === 54 ? new Date(NOW - 2 * 60 * 60 * 1000).toISOString() : null,
}));
const asked: Record<string, unknown>[] = [];
let failingGrant: string | null = null;

mock.module(new URL("../../../lib/ref-client.ts", import.meta.url).href, {
  namedExports: {
    listAppAccess: async () => ({ data: [] }),
    getGrantPackage: async () => ({
      approved_at: "2026-11-01T00:00:00Z",
      children: [{ added_at: "2026-11-01T00:00:00Z", grant_id: "grant_54", grant_status: "revoked", member_status: "revoked", object: "grant_package_child", revoked_at: null, source: null }],
      client_id: "client_1",
      created_at: "2026-11-01T00:00:00Z",
      member_count: 1,
      object: "grant_package",
      package_id: "pkg_1",
      parent_package_id: null,
      persisted_status: "revoked",
      revoked_at: null,
      scenario_id: null,
      status: "revoked",
      subject_id: "owner",
      trace_id: null,
    }),
    getCumulativeClientAccess: async () => null,
    // Like the server: filters by client and grant id, then cuts to the limit.
    listGrants: async (query: { client_id?: string; grant_id?: string; limit?: number }) => {
      asked.push(query);
      if (query.grant_id && query.grant_id === failingGrant) throw new Error("grant read failed");
      const rows = grants.filter((grant) => (!query.client_id || grant.client_id === query.client_id) && (!query.grant_id || grant.grant_id === query.grant_id));
      return { data: rows.slice(0, query.limit ?? 50), has_more: false, next_cursor: null };
    },
  },
});

test("a direct package URL does not show developer details with Developer mode off", async () => {
  const { default: Page } = await import("./page.tsx");
  developerMode = false;
  try {
    const html = renderToStaticMarkup(await Page({ params: Promise.resolve({ packageId: "pkg_1" }), searchParams: Promise.resolve({}) }));
    assert.doesNotMatch(html, /Notes app|Last read|What it can read/);
  } finally {
    developerMode = true;
  }
});

test("a package's app name and last read come from its own grants, however many grants the client holds", async () => {
  const { default: Page } = await import("./page.tsx");
  const html = renderToStaticMarkup(await Page({ params: Promise.resolve({ packageId: "pkg_1" }), searchParams: Promise.resolve({}) }));
  assert.match(html, /Notes app/);
  assert.match(html, /Last read<\/dt><dd>(?!Not available)/);
  assert.ok(asked.length > 0);
});

test("a child that cannot be read leaves the page and its controls, and says Last read is unavailable", async () => {
  const { default: Page } = await import("./page.tsx");
  failingGrant = "grant_54";
  try {
    const html = renderToStaticMarkup(await Page({ params: Promise.resolve({ packageId: "pkg_1" }), searchParams: Promise.resolve({}) }));
    assert.match(html, /Last read<\/dt><dd>Couldn’t be read right now/);
    assert.match(html, /What it can read/);
  } finally {
    failingGrant = null;
  }
});
