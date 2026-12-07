// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as React from "react";

// Risks: (1) Next already decodes route params once; decoding again turns an id
// that holds a literal `%` into a different id or a URIError. (2) A repeated
// `cursors` query value arrives as an array and must not crash the page.
// Oracle: the ids and cursor the page hands to its data reads.

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module("next/headers", { namedExports: { headers: async () => new Headers({ "accept-language": "en-US" }), cookies: async () => ({ get: () => undefined }) } });
mock.module(new URL("../../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});

const seen: { routeId?: string; stream?: string; cursor?: string | undefined } = {};
const STOP = new Error("stop after reads");
mock.module(new URL("../../../sources/connection-route.ts", import.meta.url).href, {
  namedExports: {
    connectorInstanceIdForConnection: () => null,
    resolveConnectionForRecordsRoute: async (routeId: string) => {
      seen.routeId = routeId;
      return { connector_id: "c", connection_id: "cin_1", last_run: null, collection_report: [], stream_records: [] };
    },
  },
});
mock.module(new URL("../../../lib/rs-client.ts", import.meta.url).href, {
  namedExports: {
    computeDefaultColumns: () => [],
    deriveAllColumns: () => [],
    getStreamMetadata: async () => null,
    queryRecords: async (_connector: string, stream: string, options: { cursor?: string }) => {
      seen.stream = stream;
      seen.cursor = options.cursor;
      throw STOP;
    },
    readConnectorManifests: async () => null,
    resolveSelectedColumns: () => ({ columns: [], mode: "default" }),
    stringifyCell: String,
    truncate: String,
  },
});

async function render(connector: string, stream: string, searchParams: Record<string, string | string[] | undefined> = {}) {
  const { default: Page } = await import("./page.tsx");
  return Page({ params: Promise.resolve({ connector, stream }), searchParams: Promise.resolve(searchParams) });
}

test("the records page uses route params as Next delivered them, so a literal % in an id survives", async () => {
  // Next has already turned %2541 into "%41" and %25 into "%"; decoding again gives "A" and throws.
  await assert.rejects(render("cin_100%41", "orders%"), STOP);
  assert.equal(seen.routeId, "cin_100%41");
  assert.equal(seen.stream, "orders%");
});

test("a repeated cursors value does not crash the records page", async () => {
  await assert.rejects(render("cin_1", "orders", { cursors: ["a,b", "c"] }), STOP);
  assert.equal(seen.cursor, "b");
});
