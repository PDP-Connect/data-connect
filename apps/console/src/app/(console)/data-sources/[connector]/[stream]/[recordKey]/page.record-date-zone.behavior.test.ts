// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Risk: a record's header date, a date field and a part row each read their day in a different zone, so one
// record shows two days. A saved offset (today's, winter) differs from the person's named zone on a summer date.
// Oracle: the markup a person reads, for a record dated across a daylight-saving change from today.

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module(new URL("../../../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});
// Today is 5 December (New York is on UTC-5, saved as -300); the record is from June (UTC-4).
const ZONE = "America/New_York";
mock.module(new URL("../../../../history/server-day.ts", import.meta.url).href, {
  namedExports: { readPersonLanguage: async () => "en-US", readPersonOffset: async () => -300, readPersonZone: async () => ZONE },
});

// 04:30 UTC on 15 June is 00:30 on the 15th in New York (UTC-4), and 23:30 on the 14th at today's offset (UTC-5).
const INSTANT = "2026-06-15T04:30:00.000Z";
const NOW = Date.parse("2026-12-05T12:00:00.000Z");
// The current year is left out of a date; a record page reads the date with its time of day.
const IN_ZONE = "Jun 15";
const AT_TODAYS_OFFSET = "Jun 14";

const streams = [
  {
    name: "events",
    primary_key: ["id"],
    query: { expand: [{ name: "notes" }] },
    schema: { properties: { due_at: { format: "date-time", type: "string" }, id: { type: "string" }, title: { type: "string", x_pdpp_role: "primary-title" } } },
  },
  { display: { feed_role: "part" }, name: "notes", primary_key: ["id"], relationships: [{ cardinality: "has_many", foreign_key: "event_id", stream: "events" }], schema: { properties: { event_id: { type: "string" }, id: { type: "string" } } } },
];
const parent = { data: { due_at: INSTANT, id: "e-1", title: "Lease signing" }, emitted_at: INSTANT, expanded: { notes: { data: [{ data: { event_id: "e-1", id: "n-1" }, emitted_at: INSTANT, id: "n-1", object: "record", stream: "notes", warnings: [] }], has_more: false, object: "list" } }, id: "e-1", object: "record", stream: "events", warnings: [] };

// The person's other connections of the service decide the source's one name; these records have just the one.
mock.module(new URL("../../../../lib/other-connections.ts", import.meta.url).href, { namedExports: { readOtherConnections: async () => [] } });
mock.module(new URL("../../../../sources/connection-route.ts", import.meta.url).href, {
  namedExports: {
    connectorInstanceIdForConnection: () => "inst-1",
    resolveConnectionForRecordsRoute: async () => ({ connection_id: "cin_1", connector_display_name: "Calendar", connector_id: "c", display_name: null }),
  },
});
mock.module(new URL("../../../../lib/rs-client.ts", import.meta.url).href, {
  namedExports: {
    getRecord: async () => parent,
    getStreamMetadata: async (_c: string, stream: string) =>
      stream === "events"
        ? { expand_capabilities: [{ cardinality: "has_many", child_parent_key_field: "event_id", granted: true, name: "notes", stream: "notes", target_stream: "notes", usable: true }], field_capabilities: { due_at: { granted: true, schema: { format: "date-time", type: "string" } }, title: { granted: true, role: "primary-title" } } }
        : { expand_capabilities: [], field_capabilities: { event_id: { granted: true } } },
    listConnectorManifests: async () => [{ connector_id: "c", streams }],
    queryRecords: async () => ({ data: [], has_more: false, object: "list", warnings: [] }),
  },
});

test("the header date, a date field and a part row read the same day, in the person's named zone", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const { default: Page } = await import("./page.tsx");
  const element = await Page({ params: Promise.resolve({ connector: "cin_1", recordKey: "e-1", stream: "events" }), searchParams: Promise.resolve({}) });
  const html = renderToStaticMarkup(element as React.ReactElement);
  const count = (day: string) => html.split(day).length - 1;
  assert.equal(count(AT_TODAYS_OFFSET), 0, "no date is read at today's fixed offset");
  // Header ("Updated"), the Due at field, and the part row's own title and its time (a date from 7 days).
  assert.equal(count(IN_ZONE), 4, `header, field and part row each read ${IN_ZONE}`);
});

test("a record date is the same text on the server and after hydration: the zone is an input, the browser's zone is not read", async () => {
  const { RecordDate } = await import("../../../../sources/[connector]/[stream]/[recordKey]/record-date.tsx");
  const read = (zone: string | number) => renderToStaticMarkup(React.createElement(RecordDate, { language: "en-US", now: NOW, value: INSTANT, zone }));
  assert.equal(read(ZONE), `${IN_ZONE}, 12:30 AM`);
  assert.equal(read(-300), `${AT_TODAYS_OFFSET}, 11:30 PM`, "a saved offset still reads at that offset when no named zone is known");
});
