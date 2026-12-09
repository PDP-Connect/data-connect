// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mock, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { presentTimelineRecords } from "@pdpp/operator-ui/explore/explore-data-assembler";
import { exploreRecordTitle } from "../../../../explore/explore-presentation.ts";

// Risk: a record that is not a conversation lists raw ids, objects and "true"/"false" in its details.
// Oracle: the markup a person reads, for a mail-shaped record with a body, and for one without.

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module(new URL("../../../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});
mock.module(new URL("../../../../history/server-day.ts", import.meta.url).href, { namedExports: { readPersonLanguage: async () => "en-US", readPersonOffset: async () => 0, readPersonZone: async () => 0 } });

const streams = [
  {
    name: "messages",
    primary_key: ["id"],
    query: { expand: [{ name: "body" }] },
    relationships: [{ cardinality: "has_one", foreign_key: "sender_ref", stream: "contacts" }],
    schema: {
      properties: {
        folder: { type: "string" },
        author_kind: { type: "string", x_pdpp_actor_values: { self: ["user"], service: ["assistant"], step: ["tool"] }, x_pdpp_role: "actor" },
        from_name: { type: "string", x_pdpp_role: "actor" },
        headers: { type: "object" },
        id: { type: "string" },
        is_read: { type: "boolean" },
        is_starred: { type: "boolean" },
        labels: { items: { type: "string" }, type: "array" },
        received_at: { format: "date-time", type: "string" },
        sender_ref: { type: "string" },
        sender_uuid: { format: "uuid", type: "string" },
        size_bytes: { type: "integer" },
        subject: { type: "string", x_pdpp_role: "primary-title" },
        thread_ref: { format: "uuid", type: "string" },
      },
    },
  },
  { display: { feed_role: "part" }, name: "mail_bodies", primary_key: ["id"], relationships: [{ cardinality: "has_one", foreign_key: "mail_id", stream: "messages" }], schema: { properties: { id: { type: "string" }, mail_id: { type: "string" }, text: { type: "string", x_pdpp_role: "primary-title" } } } },
];
const data: Record<string, unknown> = {
  author_kind: "user",
  folder: "Inbox",
  from_name: "Alex Rivera",
  headers: { "x-mailer": "Example 1.0" },
  id: "m-1",
  is_read: false,
  is_starred: true,
  labels: ["Housing"],
  received_at: "2026-12-04T09:00:00.000Z",
  sender_ref: "contact-7",
  sender_uuid: "9d1c2b34-0000-4000-8000-000000000001",
  size_bytes: 1842,
  subject: "Lease renewal",
  thread_ref: "3f2c9a10-0000-4000-8000-000000000000",
};
const body = { data: { id: "body-1", mail_id: "m-1", text: "Hello, the renewal is attached." }, emitted_at: "2026-12-04T09:00:00.000Z", id: "body-1", object: "record", stream: "mail_bodies", warnings: [] };
const garmin = JSON.parse(readFileSync(new URL("../../../../../../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/garmin_browser/manifest.json", import.meta.url), "utf8"));
const statusAt = "2026-03-02T08:00:00.000Z";
const statusData = { id: "2026-03-02", date: "2026-03-02", last_night_average_ms: 48, weekly_average_ms: 51, status: "BALANCED" };
let statusManifest = garmin;
let withBody = true;
// Since a missing live role no longer erases the installed declaration, a test about one actor field
// takes the record's other declared actors out of the data, so only the field under test can name someone.
async function withOnlyActor<T>(field: string, run: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(["author_kind", "from_name"].filter(name => name !== field).map(name => [name, data[name]]));
  for (const name of Object.keys(saved)) delete data[name];
  try {
    return await run();
  } finally {
    Object.assign(data, saved);
  }
}
let actorNames = ["from_name"];
// Live field capabilities a test overrides for one field, merged over the defaults above:
// a capability with no role, or an explicit denial, for a field the manifest declares.
let liveOverrides: Record<string, { granted?: boolean; role?: string; type?: string; currency?: string; currency_field?: string }> = {};

// The person's other connections of the service, and the name this connection was saved under.
let otherConnections: Array<{ connection_id: string; connector_display_name: string; connector_id: string; display_name: string }> = [];
let garminSavedName: string | null = null;
mock.module(new URL("../../../../lib/other-connections.ts", import.meta.url).href, { namedExports: { readOtherConnections: async () => otherConnections } });
mock.module(new URL("../../../../sources/connection-route.ts", import.meta.url).href, {
  namedExports: {
    connectorInstanceIdForConnection: () => "inst-1",
    resolveConnectionForRecordsRoute: async (id: string) => id === "cin_garmin"
      ? { connection_id: id, connector_display_name: garmin.display_name, connector_id: garmin.connector_key, display_name: garminSavedName }
      : { connection_id: id, connector_display_name: "Mail", connector_id: "c", display_name: null },
  },
});
mock.module(new URL("../../../../lib/rs-client.ts", import.meta.url).href, {
  namedExports: {
    getRecord: async (_c: string, stream: string) => {
      if (stream === "mail_bodies") return body;
      if (stream === "hrv") return { data: statusData, emitted_at: statusAt, expanded: {}, id: statusData.id, object: "record", stream, warnings: [] };
      return { data, emitted_at: data.received_at, expanded: withBody ? { body } : {}, id: "m-1", object: "record", stream: "messages", warnings: [] };
    },
    getStreamMetadata: async (_c: string, stream: string) =>
      stream === "hrv"
        ? { expand_capabilities: [], field_capabilities: {}, consent_time_field: "date", cursor_field: "date" }
        : stream === "messages"
        ? { expand_capabilities: [{ cardinality: "has_one", child_parent_key_field: "mail_id", granted: true, name: "body", stream: "mail_bodies", target_stream: "mail_bodies", usable: true }], field_capabilities: { ...Object.fromEntries(actorNames.map((name) => [name, { granted: true, role: "actor" }])), subject: { role: "primary-title" }, ...liveOverrides } }
        : { expand_capabilities: [], field_capabilities: { text: { granted: true, role: "primary-title" } } },
    listConnectorManifests: async () => [{ connector_id: "c", streams }, statusManifest],
    queryRecords: async () => ({ data: [], has_more: false, object: "list", warnings: [] }),
  },
});

async function render(stream = "messages", searchParams: Record<string, string> = {}, recordKey = "m-1", connector = "cin_1") {
  const { default: Page } = await import("./page.tsx");
  const element = await Page({ params: Promise.resolve({ connector, recordKey, stream }), searchParams: Promise.resolve(searchParams) });
  return renderToStaticMarkup(element as React.ReactElement);
}

/** The breadcrumb line a person walks back through, as drawn text. */
function breadcrumb(html: string): string {
  const nav = /<nav aria-label="Breadcrumb">[\s\S]*?<\/nav>/.exec(html)?.[0] ?? "";
  assert.ok(nav, "the page draws a breadcrumb");
  return nav;
}

test("a record with a body keeps plain values and dates under Details, reads yes/no as Yes or No, and leaves ids and objects off the page", async () => {
  withBody = true;
  const html = await render();
  assert.ok(html.includes("Hello, the renewal is attached."));
  const fold = html.indexOf("<details");
  assert.ok(fold > html.indexOf("Hello, the renewal"), "the details sit after the text");
  const details = html.slice(fold);
  assert.ok(details.includes("Inbox") && details.includes("1842"), "plain values stay");
  // One name for the fold, and the declared author is read above the body, not inside it.
  assert.ok(html.includes(">Details<") && !html.includes("Other details"));
  assert.ok(html.indexOf("Alex Rivera") > -1 && html.indexOf("Alex Rivera") < html.indexOf("Hello, the renewal"), "the author is above the body");
  assert.ok(!details.includes("Alex Rivera") && !details.includes("From name"), "and not in the fold");
  assert.match(details, /Read<[\s\S]*?>No</);
  assert.match(details, /Starred<[\s\S]*?>Yes</);
  assert.ok(!html.includes("Is read") && !html.includes("Is starred") && !html.includes(">true<") && !html.includes(">false<"));
  assert.ok(!html.includes("x-mailer") && !html.includes("3f2c9a10") && !html.includes("body-1"), "objects, uuids and ids are not read here");
});

test("the page's title is the record's own subject, not its kind", async () => {
  withBody = true;
  const html = await render();
  assert.match(html, /<h1 class="rr-g-page__title">Lease renewal<\/h1>/);
});

test("the page title is the declared title field verbatim: a mail record's subject becomes the page's title", async () => {
  withBody = true;
  data.subject = "Your March statement";
  try {
    const html = await render();
    assert.match(html, /<h1 class="rr-g-page__title">Your March statement<\/h1>/);
  } finally {
    data.subject = "Lease renewal";
  }
});

for (const [declared, expected] of [[undefined, "Your Garmin HRV status"], ["Overnight reading", "Overnight reading"]] as const) {
  test(`the record page and Explore agree on the nameless status title ${declared ? "with an authored singular" : "from the shipped kind"}`, async (t) => {
    const now = Date.parse("2026-12-07T12:00:00Z");
    t.mock.timers.enable({ apis: ["Date"], now });
    statusManifest = declared ? { ...garmin, streams: garmin.streams.map((stream: { name: string; display?: object }) =>
      stream.name === "hrv" ? { ...stream, display: { ...stream.display, singular_label: declared } } : stream) } : garmin;
    try {
      const html = await render("hrv", {}, statusData.id, "cin_garmin");
      const [row] = await presentTimelineRecords([{
        connector_id: garmin.connector_key, connector_instance_id: "inst-1", stream: "hrv", record_key: statusData.id,
        object: "timeline_record", emitted_at: statusAt, semantic_time: statusData.date, data: statusData,
      }], [], { listConnectorManifests: async () => [statusManifest] } as never);
      assert.ok(row);
      const title = `${expected} from Mar 2`;
      assert.deepEqual([/<h1 class="rr-g-page__title">([^<]+)<\/h1>/.exec(html)?.[1], exploreRecordTitle({ ...row, now, language: "en-US" })], [title, title]);
      assert.equal((breadcrumb(html).match(/>Your Garmin HRV status</g) ?? []).length, 1, "the trail names the kind once");
    } finally {
      statusManifest = garmin;
    }
  });
}

test("the breadcrumb names the record by the same title the page is titled with", async () => {
  withBody = true;
  data.subject = "Your March statement";
  try {
    const html = await render("messages", { technical: "1" });
    assert.ok(breadcrumb(html).includes("Your March statement"), "the crumb carries the record's title");
  } finally {
    data.subject = "Lease renewal";
  }
});

test("technical details use the declared currency of each amount", async () => {
  Object.assign(data, { balance: 123456, balance_currency: "USD", fee: 250 });
  liveOverrides = {
    balance: { type: "currency_minor_units", currency_field: "balance_currency" },
    fee: { type: "currency_minor_units", currency: "USD" },
  };
  try {
    const html = await render("messages", { technical: "1" });
    assert.match(html, /Technical details for this record/);
    assert.match(html, />\$1,234\.56</);
    assert.match(html, />\$2\.50</);
  } finally {
    delete data.balance;
    delete data.balance_currency;
    delete data.fee;
    liveOverrides = {};
  }
});

test("a record with no body shows its fields in the open under the same rule", async () => {
  withBody = false;
  const html = await render();
  assert.ok(!html.includes("<details"));
  assert.ok(html.includes("Alex Rivera") && html.includes("1842"));
  assert.match(html, /Starred<[\s\S]*?>Yes</);
  assert.ok(!html.includes("x-mailer") && !html.includes("3f2c9a10"));
});

for (const [declared, field, value] of [["a relationship's foreign key", "sender_ref", "contact-7"], ["a uuid format", "sender_uuid", "9d1c2b34"]] as const) {
  test(`an author field the manifest declares as ${declared} is an identifier: not above the body, and not on the page`, async () => {
    withBody = true;
    actorNames = [field];
    try {
      const html = await withOnlyActor(field, render);
      assert.ok(!html.includes(value), "an identifier is left to the technical details page");
      // No author line is drawn for it: the text is the first thing under the title.
      assert.ok(!html.includes("rr-g-record-author"));
    } finally {
      actorNames = ["from_name"];
    }
  });
}

test("an author field with no id declaration is read above the body", async () => {
  withBody = true;
  const html = await render();
  assert.match(html, /rr-g-record-author">Alex Rivera</);
});

test("a field the installed manifest declares as actor, that the live capability gives no role, still names the author", async () => {
  withBody = true;
  actorNames = [];
  liveOverrides = { from_name: { granted: true } };
  try {
    const html = await withOnlyActor("from_name", render);
    assert.match(html, /rr-g-record-author">Alex Rivera</);
  } finally {
    actorNames = ["from_name"];
    liveOverrides = {};
  }
});

test("a field the live capability denies never appears on the page, even where the manifest declares it as actor", async () => {
  withBody = true;
  actorNames = [];
  liveOverrides = { from_name: { granted: false } };
  try {
    const html = await withOnlyActor("from_name", render);
    assert.ok(!html.includes("Alex Rivera"), "a denied field's value is read nowhere");
    assert.ok(!html.includes("rr-g-record-author"), "and it names no author");
  } finally {
    actorNames = ["from_name"];
    liveOverrides = {};
  }
});

test("the first declared author that can be shown is the one read: an identifier first does not hide a name after it", async () => {
  withBody = true;
  actorNames = ["sender_ref", "from_name"];
  try {
    const html = await render();
    assert.match(html, /rr-g-record-author">Alex Rivera</);
    assert.ok(!html.includes("contact-7"));
  } finally {
    actorNames = ["from_name"];
  }
});

for (const [value, shown] of [["user", "You"], ["assistant", "Mail"]] as const) {
  test(`an author value the manifest declares as ${shown === "You" ? "the owner" : "the service"} reads "${shown}" above the body, as on a conversation`, async () => {
    withBody = true;
    actorNames = ["author_kind"];
    data.author_kind = value;
    try {
      const html = await render();
      assert.match(html, new RegExp(`rr-g-record-author">${shown}<`));
      assert.ok(!html.includes(`>${value}<`));
    } finally {
      actorNames = ["from_name"];
      data.author_kind = "user";
    }
  });
}

test("an author value the manifest does not list, or lists as a step, names nobody above the body", async () => {
  withBody = true;
  actorNames = ["author_kind"];
  try {
    for (const value of ["robot", "tool"]) {
      data.author_kind = value;
      assert.ok(!(await withOnlyActor("author_kind", render)).includes("rr-g-record-author"), value);
    }
  } finally {
    actorNames = ["from_name"];
    data.author_kind = "user";
  }
});

/** The link under the record's technical details, as a person reads it. */
function browseAllLink(html: string): string {
  const link = /<a class="rr-x-stream-all"[^>]*>([^<]*)<\/a>/.exec(html)?.[1];
  assert.ok(link, "the page draws the link to the rest of this kind");
  return link.replace(/&#x27;|&#39;/g, "'");
}

test("the link to the rest of a kind keeps the service's own spelling, and names no account while the service is connected once", async () => {
  garminSavedName = `${garmin.display_name} \u00b7 Home`;
  otherConnections = [];
  try {
    assert.equal(browseAllLink(await render("hrv", { technical: "1" }, statusData.id, "cin_garmin")), "Browse all Garmin HRV status \u2192");
  } finally {
    garminSavedName = null;
  }
});

test("the link to the rest of a kind names the full source when the service is connected more than once", async () => {
  garminSavedName = `${garmin.display_name} \u00b7 Home`;
  otherConnections = [{ connection_id: "cin_garmin_work", connector_display_name: garmin.display_name, connector_id: garmin.connector_key, display_name: `${garmin.display_name} \u00b7 Work` }];
  try {
    const html = await render("hrv", { technical: "1" }, statusData.id, "cin_garmin");
    assert.equal(browseAllLink(html), `Browse all Garmin HRV status in ${garmin.display_name} \u00b7 Home \u2192`);
    assert.ok(breadcrumb(await render("hrv", {}, statusData.id, "cin_garmin")).includes(`${garmin.display_name} \u00b7 Home`), "the trail names the same source");
  } finally {
    garminSavedName = null;
    otherConnections = [];
  }
});
