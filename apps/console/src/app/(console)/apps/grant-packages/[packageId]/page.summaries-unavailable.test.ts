// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Risk: the app name and last read come from a second lookup. When that lookup throws after the package itself
// loaded, the whole page rejects and the owner loses the Remove access action. Oracle: the rendered page.

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module(new URL("../../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});
mock.module(new URL("../../load-grant-connector-manifests.ts", import.meta.url).href, {
  namedExports: { loadGrantConnectorManifests: async () => ({ manifests: [], unavailable: false }) },
});
mock.module(new URL("../../load-source-names.ts", import.meta.url).href, {
  namedExports: { loadSourceNames: async () => ({}) },
});
mock.module(new URL("../../packages/[packageId]/revoke-action.ts", import.meta.url).href, {
  namedExports: { revokePackageAction: async () => {} },
});

let summaries: () => Promise<unknown> = async () => ({ data: [] });
let listGrantsImpl: ((opts: { client_id?: string; grant_id?: string; limit?: number }) => Promise<unknown>) | null = null;
const packageRecord = {
  approved_at: "2026-12-01T00:00:00.000Z",
  children: [] as unknown[],
  client_id: "client_x",
  created_at: "2026-12-01T00:00:00.000Z",
  package_id: "pkg_1",
  parent_package_id: null,
  persisted_status: "active",
  status: "active",
};
mock.module(new URL("../../../lib/ref-client.ts", import.meta.url).href, {
  namedExports: {
    getCumulativeClientAccess: async () => null,
    getGrantPackage: async () => packageRecord,
    listGrants: (opts: { client_id?: string; grant_id?: string; limit?: number }) => (listGrantsImpl ? listGrantsImpl(opts) : summaries()),
  },
});

const child = { added_at: "2026-12-01T00:00:00.000Z", grant_id: "g_child", grant_status: "active", member_status: "active", object: "grant_package_child", revoked_at: null, source: null };

async function render() {
  const { default: Page } = await import("./page.tsx");
  return renderToStaticMarkup(await Page({ params: Promise.resolve({ packageId: "pkg_1" }), searchParams: Promise.resolve({}) }));
}

test("a package that can be removed still renders, with its name and last read marked unavailable, when the summaries lookup throws", async () => {
  summaries = async () => {
    throw new Error("grant list exploded");
  };
  packageRecord.children = [child];
  const html = await render().finally(() => { packageRecord.children = []; });
  assert.match(html, /Remove access/, "the revoke action is still there");
  assert.match(html, /Could not be loaded/, "the last read says it is unavailable, not never read");
  assert.match(html, /could not be loaded\. You can still remove access/);
});

test("with the summaries lookup answering, the page shows no unavailable notice", async () => {
  summaries = async () => ({ data: [] });
  const html = await render();
  assert.match(html, /Remove access/);
  assert.doesNotMatch(html, /Could not be loaded|You can still remove access/);
});

test("the name and last read come from the package's own grants even when the client has more than fifty others", async () => {
  const unrelated = Array.from({ length: 60 }, (_, index) => ({
    client: { client_id: "client_x", client_name: "Wrong App", registration_mode: null },
    grant_id: `g_other_${index}`,
    last_at: "2026-12-04T00:00:00.000Z",
  }));
  const childSummary = { client: { client_id: "client_x", client_name: "Right App", registration_mode: null }, grant_id: "g_child", last_at: "2026-12-02T00:00:00.000Z" };
  const all = [...unrelated, childSummary];
  const asked: unknown[] = [];
  packageRecord.children = [child];
  listGrantsImpl = async (opts) => {
    asked.push(opts);
    const rows = opts.grant_id ? all.filter((grant) => grant.grant_id === opts.grant_id) : all.slice(0, opts.limit);
    return { data: rows };
  };
  try {
    const html = await render();
    assert.match(html, /Right App/);
    assert.doesNotMatch(html, /Wrong App/);
    assert.deepEqual(asked, [{ client_id: "client_x", grant_id: "g_child", limit: 1 }]);
  } finally {
    packageRecord.children = [];
    listGrantsImpl = null;
  }
});
