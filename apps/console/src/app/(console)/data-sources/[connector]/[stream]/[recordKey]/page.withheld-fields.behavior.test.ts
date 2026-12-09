// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Risk: a field this app may not read reaches the browser anyway: in the record's Details (the inspector's
// props are serialized to the client), as the header date, or inside a link built from it.
// Oracle: the markup of the record page and every prop the page hands to the inspector, for a record whose
// withheld fields are a text, the stream's source time and a link to another record.

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module(new URL("../../../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});
mock.module(new URL("../../../../history/server-day.ts", import.meta.url).href, { namedExports: { readPersonLanguage: async () => "en-US", readPersonOffset: async () => 0, readPersonZone: async () => 0 } });
// The inspector is a client component: whatever the page passes it is sent to the browser.
let inspectorProps: unknown = null;
mock.module(new URL("../../../../components/record-inspector.tsx", import.meta.url).href, {
  namedExports: {
    RecordInspector: (props: unknown) => {
      inspectorProps = props;
      return null;
    },
  },
});

const WITHHELD_TIME = "2019-03-04T09:00:00.000Z";
const streams = [
  {
    name: "visits",
    primary_key: ["id"],
    relationships: [{ cardinality: "has_one", foreign_key: "case_ref", name: "case", stream: "cases" }],
    schema: {
      properties: {
        case_ref: { type: "string" },
        diagnosed_at: { format: "date-time", type: "string" },
        diagnosis: { type: "string" },
        id: { type: "string" },
        subject: { type: "string", x_pdpp_role: "primary-title" },
      },
    },
  },
  { name: "cases", primary_key: ["id"], schema: { properties: { id: { type: "string" } } } },
];
const record = {
  data: { case_ref: "SECRET-case", diagnosed_at: WITHHELD_TIME, diagnosis: "SECRET-diagnosis", id: "v-1", subject: "Checkup" },
  emitted_at: "2026-12-01T00:00:00.000Z",
  expanded: {},
  id: "v-1",
  object: "record",
  stream: "visits",
  warnings: [],
};
let fieldPolicyReadable = true;

// The person's other connections of the service decide the source's one name; these records have just the one.
mock.module(new URL("../../../../lib/other-connections.ts", import.meta.url).href, { namedExports: { readOtherConnections: async () => [] } });
mock.module(new URL("../../../../sources/connection-route.ts", import.meta.url).href, {
  namedExports: {
    connectorInstanceIdForConnection: () => "inst-1",
    resolveConnectionForRecordsRoute: async () => ({ connection_id: "cin_1", connector_display_name: "Clinic", connector_id: "c", display_name: null }),
  },
});
mock.module(new URL("../../../../lib/rs-client.ts", import.meta.url).href, {
  namedExports: {
    getRecord: async () => record,
    getStreamMetadata: async (_c: string, stream: string) => {
      if (stream !== "visits") return { expand_capabilities: [], field_capabilities: {} };
      if (!fieldPolicyReadable) return null;
      return {
        consent_time_field: "diagnosed_at",
        cursor_field: null,
        expand_capabilities: [],
        field_capabilities: {
          case_ref: { granted: false },
          diagnosed_at: { granted: false },
          diagnosis: { granted: false },
          id: { granted: true },
          subject: { granted: true, role: "primary-title" },
        },
      };
    },
    listConnectorManifests: async () => [{ connector_id: "c", streams }],
    queryRecords: async () => ({ data: [], has_more: false, object: "list", warnings: [] }),
  },
});

async function render(searchParams: Record<string, string> = {}) {
  const { default: Page } = await import("./page.tsx");
  const element = await Page({ params: Promise.resolve({ connector: "cin_1", recordKey: "v-1", stream: "visits" }), searchParams: Promise.resolve(searchParams) });
  return renderToStaticMarkup(element as React.ReactElement);
}

function assertNoWithheldValue(text: string, where: string) {
  for (const value of ["SECRET-case", "SECRET-diagnosis", "2019", "Mar 4"]) {
    assert.ok(!text.includes(value), `${where} carries the withheld value ${value}`);
  }
}

test("the technical page hands the inspector no withheld value: not in its body, its fields, its source time or its links", async () => {
  fieldPolicyReadable = true;
  inspectorProps = null;
  await render({ technical: "1" });
  assert.ok(inspectorProps, "the technical page draws the inspector");
  const sent = JSON.stringify(inspectorProps);
  assertNoWithheldValue(sent, "the inspector's props");
  assert.ok(sent.includes("Checkup"), "a readable field still reaches the inspector");
  assert.equal((inspectorProps as { record: { semanticTimestamp: unknown } }).record.semanticTimestamp, null);
});

test("the record page shows no withheld value, and dates the record by when it was saved", async () => {
  fieldPolicyReadable = true;
  const html = await render();
  assertNoWithheldValue(html, "the record page");
  assert.match(html, /<h1 class="rr-g-page__title">Checkup<\/h1>/);
  assert.ok(html.includes("Dec 1"), "the header falls back to the saved time");
});

test("a record whose field permissions cannot be read is not shown", async () => {
  fieldPolicyReadable = false;
  try {
    await assert.rejects(render({ technical: "1" }), /Field permissions could not be read/);
    await assert.rejects(render(), /Field permissions could not be read/);
  } finally {
    fieldPolicyReadable = true;
  }
});
