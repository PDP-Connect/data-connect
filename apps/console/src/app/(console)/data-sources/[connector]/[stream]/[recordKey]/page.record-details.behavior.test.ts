// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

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
        snippet: { type: "string", x_pdpp_role: "secondary" },
        subject: { type: "string", x_pdpp_role: "primary-title" },
        thread_ref: { format: "uuid", type: "string" },
      },
    },
  },
  { display: { feed_role: "part" }, name: "mail_bodies", primary_key: ["id"], relationships: [{ cardinality: "has_one", foreign_key: "mail_id", stream: "messages" }], schema: { properties: { id: { type: "string" }, mail_id: { type: "string" }, text: { type: "string", x_pdpp_role: "primary-title" } } } },
  // A stream that declares no title field and carries no readable text: its records can only be named from their kind.
  // Its declared label differs from any prettified form of the stream name, so the trail proves the manifest label is read.
  { display: { label: "Calendar entries" }, name: "events", primary_key: ["id"], schema: { properties: { id: { type: "string" }, received_at: { format: "date-time", type: "string" } } } },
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
const eventsData = { id: "evt-9", received_at: "2026-03-02T08:00:00.000Z" };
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
let liveOverrides: Record<string, { granted?: boolean; role?: string }> = {};

mock.module(new URL("../../../../sources/connection-route.ts", import.meta.url).href, {
  namedExports: {
    connectorInstanceIdForConnection: () => "inst-1",
    resolveConnectionForRecordsRoute: async () => ({ connection_id: "cin_1", connector_display_name: "Mail", connector_id: "c", display_name: null }),
  },
});
mock.module(new URL("../../../../lib/rs-client.ts", import.meta.url).href, {
  namedExports: {
    getRecord: async (_c: string, stream: string) => {
      if (stream === "mail_bodies") return body;
      if (stream === "events") return { data: eventsData, emitted_at: eventsData.received_at, expanded: {}, id: "evt-9", object: "record", stream: "events", warnings: [] };
      return { data, emitted_at: data.received_at, expanded: withBody ? { body } : {}, id: "m-1", object: "record", stream: "messages", warnings: [] };
    },
    getStreamMetadata: async (_c: string, stream: string) =>
      stream === "events"
        ? { expand_capabilities: [], field_capabilities: {} }
        : stream === "messages"
        ? { expand_capabilities: [{ cardinality: "has_one", child_parent_key_field: "mail_id", granted: true, name: "body", stream: "mail_bodies", target_stream: "mail_bodies", usable: true }], field_capabilities: { ...Object.fromEntries(actorNames.map((name) => [name, { granted: true, role: "actor" }])), subject: { role: "primary-title" }, ...liveOverrides } }
        : { expand_capabilities: [], field_capabilities: { text: { granted: true, role: "primary-title" } } },
    listConnectorManifests: async () => [{ connector_id: "c", streams }],
    queryRecords: async () => ({ data: [], has_more: false, object: "list", warnings: [] }),
  },
});

async function render(stream = "messages", searchParams: Record<string, string> = {}, recordKey = "m-1") {
  const { default: Page } = await import("./page.tsx");
  const element = await Page({ params: Promise.resolve({ connector: "cin_1", recordKey, stream }), searchParams: Promise.resolve(searchParams) });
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
  assert.match(details, /Author kind<\/span><p[^>]*>user<\/p>/);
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

const senderCases = [
  { kind: "plain", stored: "ada", shown: "Ada" },
  { kind: "BOM-prefixed", stored: "\uFEFFada", shown: null },
  { kind: "address", stored: "ada@example.test", shown: null },
  { kind: "opaque id", stored: "aGVsbG8gd29ybGQ", shown: null },
  { kind: "link", stored: "https://example.invalid/a", shown: null },
  { kind: "dotless i", stored: "ışık", shown: "Işık" },
] as const;

for (const { kind, stored, shown } of senderCases) {
  for (const subject of ["Lease renewal", ""]) {
    for (const expanded of [false, true]) {
      test(`shows a ${kind} sender with a ${subject ? "present" : "blank"} subject and ${expanded ? "an expanded body" : "a snippet"}`, async () => {
        withBody = expanded;
        data.subject = subject;
        data.snippet = "Hello there";
        data.from_name = stored;
        try {
          const html = await withOnlyActor("from_name", render);
          const heading = subject || (shown ? `From ${shown}` : data.snippet);
          assert.equal(/<h1[^>]*>([^<]*)<\/h1>/.exec(html)?.[1], heading);
          assert.ok(html.includes(expanded ? "Hello, the renewal is attached." : "Hello there"));
          if (shown) {
            assert.equal(html.split(shown).length - 1, 1, "one attribution across heading, byline and rows");
            if (subject) assert.ok(html.includes(expanded ? `>${shown}</p>` : `From ${shown} · `));
          } else {
            assert.ok(!html.includes(stored) && !html.includes("From Ada") && !html.includes("From ada"));
            assert.ok(!html.includes("rr-g-record-author"));
          }
          assert.ok(!html.includes(">From name<"), "the sender has no field row");
          assert.ok(html.includes(">Inbox<"), "the ordinary field rows still render");
          assert.equal(html.includes(">Snippet<"), expanded && heading !== data.snippet);
        } finally {
          data.subject = "Lease renewal";
          data.from_name = "Alex Rivera";
          delete data.snippet;
        }
      });
    }
  }
}

test("a subject that says From Ada still has its own sender line", async () => {
  withBody = false;
  data.subject = "From Ada";
  data.snippet = "Hello there";
  data.from_name = "ada";
  try {
    const html = await withOnlyActor("from_name", render);
    assert.match(html, /<h1[^>]*>From Ada<\/h1>/);
    assert.match(html, /From Ada · /);
  } finally {
    data.subject = "Lease renewal";
    data.from_name = "Alex Rivera";
    delete data.snippet;
  }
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

test("a record whose stream declares no title field and has no readable text is titled by the human kind of its stream, never a raw id", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-07T12:00:00Z") });
  const html = await render("events", {}, "evt-9");
  // The kind row's title rule, on the page: "Events" to "Event", plus the date it is from.
  assert.match(html, /<h1 class="rr-g-page__title">Event from Mar 2<\/h1>/);
  assert.ok(!html.includes(">evt-9<"), "the raw record id is not read as text");
  // The kind crumb in the trail is the manifest's declared label, not the wire name and not a prettified stream name.
  assert.ok(breadcrumb(html).includes(">Calendar entries<"), "the trail names the kind by its declared label");
  assert.ok(!breadcrumb(html).includes(">Events<"), "the trail does not fall back to a prettified stream name");
  // The data source is named in the trail by its label, not its id.
  assert.ok(breadcrumb(html).includes(">Mail<"), "the trail names the data source");
  // The kind is named once: a record titled from its kind adds no redundant second kind crumb.
  assert.equal((breadcrumb(html).match(/>Calendar entries</g) ?? []).length, 1, "the kind crumb is not repeated");
  assert.ok(!html.includes(">events<"), "the raw stream name is not read as text");
});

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
      const html = await withOnlyActor("author_kind", render);
      assert.ok(!html.includes("rr-g-record-author"), value);
      assert.match(html, new RegExp(`Author kind</span><p[^>]*>${value}</p>`));
    }
  } finally {
    actorNames = ["from_name"];
    data.author_kind = "user";
  }
});
