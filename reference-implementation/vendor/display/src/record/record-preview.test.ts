// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Round-6 lead currency correction: units without a declared currency carry no symbol.
import assert from "node:assert/strict";
import test from "node:test";
import { buildRecordPreview, rowPrimary } from "./record-preview.ts";

test("returns null when no record body is available", () => {
  assert.equal(buildRecordPreview("message", null), null);
});

test("falls back to a generic field table when no presentation roles are declared", () => {
  const preview = buildRecordPreview("money", { amount_cents: -1245, merchant: "Cafe", memo: "Lunch" });

  assert.equal(preview?.kind, "generic");
  assert.equal(preview?.amount, undefined);
  assert.deepEqual(
    preview?.fields?.map(({ name, value }) => [name, value]),
    [
      ["amount_cents", "-1245"],
      ["merchant", "Cafe"],
      ["memo", "Lunch"],
    ]
  );
});

test("builds a role-backed money preview and formats declared currency cents", () => {
  const preview = buildRecordPreview(
    "money",
    { amount: -1245, currency: "USD", memo: "Lunch", merchant: "Bluebird Bakery" },
    { amount: "currency" },
    { amount: "amount", memo: "secondary", merchant: "primary-title" }
  );

  assert.deepEqual(
    {
      amount: preview?.amount,
      amountPositive: preview?.amountPositive,
      body: preview?.body,
      kind: preview?.kind,
      title: preview?.title,
    },
    {
      amount: "-12.45",
      amountPositive: false,
      body: "Lunch",
      kind: "money",
      title: "Bluebird Bakery",
    }
  );
});

test("an explicit declared milliunits type divides by 1000", () => {
  const preview = buildRecordPreview(
    "money",
    { amount: -12_450 },
    { amount: "currency_milliunits" },
    { amount: "amount" }
  );

  assert.equal(preview?.amount, "-12.45");
});

test("builds a role-backed message preview", () => {
  const preview = buildRecordPreview("message", { content: "Hello", sender: "Ada", subject: "Thread" }, null, {
    content: "secondary",
    sender: "actor",
    subject: "primary-title",
  });

  assert.deepEqual(
    { author: preview?.author, body: preview?.body, kind: preview?.kind, title: preview?.title },
    { author: "Ada", body: "Hello", kind: "message", title: "Thread" }
  );
});

test("builds a role-backed event preview with a UTC time label", () => {
  const preview = buildRecordPreview(
    "event",
    { notes: "Room 1", starts_at: "2026-05-22T18:00:00Z", title: "Launch" },
    null,
    { notes: "secondary", starts_at: "event-time", title: "primary-title" }
  );

  assert.deepEqual(
    { body: preview?.body, eventTime: preview?.eventTime, kind: preview?.kind, title: preview?.title },
    { body: "Room 1", eventTime: "6:00\u00a0PM", kind: "event", title: "Launch" }
  );
});

test("keeps the written clock and day of a declared event", () => {
  const startsAt = "2026-11-25T00:30:00";
  const preview = buildRecordPreview(
    "event",
    { starts_at: startsAt, title: "Launch" },
    null,
    { starts_at: "event-time", title: "primary-title" }
  );
  assert.equal(preview?.eventAt, startsAt);
  assert.equal(preview?.eventTime, "12:30\u00a0AM");
});

test("an event-kind record with a declared-but-EMPTY primary-title renders a placeholder, not the id", () => {
  // A codex/messages-shaped record: content (primary-title) is blank, but the
  // event-time role keeps it kind=event. It must show "(no content)" — not fall
  // through title-less to the row's identity-key (bare-UUID) fallback.
  const preview = buildRecordPreview(
    "event",
    { content: "", id: "019dfeb4-...:208455", timestamp: "2026-06-25T17:00:00Z" },
    null,
    { content: "primary-title", role: "actor", timestamp: "event-time" }
  );

  assert.equal(preview?.kind, "event");
  assert.equal(preview?.title, "(no content)");
  assert.equal(preview?.eventTime, "5:00\u00a0PM");
});

test("builds a role-backed titled preview", () => {
  const preview = buildRecordPreview("titled", { author: "Ada", body: "Long form", title: "On Protocols" }, null, {
    author: "actor",
    body: "secondary",
    title: "primary-title",
  });

  assert.deepEqual(
    { author: preview?.author, body: preview?.body, kind: preview?.kind, title: preview?.title },
    { author: "Ada", body: "Long form", kind: "titled", title: "On Protocols" }
  );
});

test("generic preview uses declared title and body roles only", () => {
  const preview = buildRecordPreview(
    "generic",
    { amount_cents: 1245, id: "rec_1", name: "Opaque record", summary: "Declared summary" },
    null,
    { name: "primary-title", summary: "secondary" }
  );

  assert.equal(preview?.kind, "generic");
  assert.equal(preview?.title, "Opaque record");
  assert.equal(preview?.body, "Declared summary");
  assert.deepEqual(
    preview?.fields?.map(({ name, value }) => [name, value]),
    [["amount_cents", "1245"]]
  );
});

test("declared stream with null content renders a placeholder, NOT an operational field dump", () => {
  // A gmail/messages-shaped record whose declared content (subject/snippet) was
  // not collected: subject=null, but operational fields (labels/is_seen/is_draft)
  // are present. It MUST NOT dump those as a key/value wall.
  const preview = buildRecordPreview(
    "message",
    {
      from_name: null,
      id: "rec_1",
      is_draft: false,
      is_seen: false,
      labels: ["\\Inbox"],
      snippet: null,
      subject: null,
    },
    null,
    { from_name: "actor", snippet: "secondary", subject: "primary-title" }
  );
  assert.equal(preview?.kind, "generic");
  assert.equal(preview?.title, "(no subject)");
  // NEVER surfaces the undeclared operational fields as a key/value table.
  assert.equal(preview?.fields, undefined);
});

test("kinds without role-backed card slots render as generic previews", () => {
  for (const kind of ["activity", "location", "reader"] as const) {
    const preview = buildRecordPreview(kind, { distance: 5000, lat: 37.77, lng: -122.41, name: "Run" });

    assert.equal(preview?.kind, "generic");
    assert.equal(preview?.coordinates, undefined);
    assert.equal(preview?.stats, undefined);
  }
});

test("declared identifier-named titles use human values and reject identifier values", () => {
  for (const field of ["id", "user_id", "userId"]) {
    const human = buildRecordPreview("titled", { [field]: "First appointment" }, undefined,
      { [field]: "primary-title" });
    assert.equal(rowPrimary(human, "Titled"), "First appointment");

    const identifier = buildRecordPreview("titled", { [field]: "12345678-1234-1234-1234-123456789abc" }, undefined,
      { [field]: "primary-title" });
    assert.equal(rowPrimary(identifier, "Titled"), "Titled");
  }
});

test("declared title fields ending in id syllables remain human content", () => {
  for (const field of ["grid", "paid", "solid"]) {
    assert.equal(buildRecordPreview("titled", { [field]: "Downtown schedule" }, undefined,
      { [field]: "primary-title" })?.title, "Downtown schedule");
  }
  for (const field of ["id", "ID", "uuid", "guid", "message_id", "messageId", "messageID", "message_uuid", "messageUuid", "messageGUID"]) {
    assert.equal(buildRecordPreview("titled", { [field]: "Internal key" }, undefined,
      { [field]: "primary-title" })?.title, "Internal key");
  }
  const preview = buildRecordPreview("generic", { grid: "Schedule", paid: true });
  assert.deepEqual(preview?.fields?.map(field => field.name), ["grid", "paid"]);
});


test("row names reject raw UUID and structured fallbacks but retain an authored kind name", () => {
  assert.equal(rowPrimary(null, "12345678-1234-1234-1234-123456789abc"), "Record");
  assert.equal(rowPrimary(null, '{"internal":"value"}'), "Record");
  assert.equal(rowPrimary(null, '["pop","rock"]'), "Record");
  assert.equal(rowPrimary(null, "Saved post"), "Saved post");
  assert.equal(rowPrimary({kind: "titled", title: "Declared name"}, "Saved post"), "Declared name");
});

test("record previews omit page code from generic fields and declared text slots", () => {
  const markup = "<section>Page source</section>";
  const script = "window.pageData={ready:true};";
  const prose = "See https://example.test/guide#start for the steps.";
  const data = { markup, script, prose };
  assert.deepEqual(buildRecordPreview("generic", data)?.fields?.map(field => field.name), ["prose"]);
  const typed = buildRecordPreview("titled", data, undefined, { markup: "primary-title", script: "secondary" });
  assert.equal(typed?.body, undefined);
  assert.equal(typed?.titleFallback?.bodyFirstLine, undefined);
  assert.notEqual(typed?.title, markup);
  const rich = buildRecordPreview("generic", data, undefined, { markup: "primary-title" }, [], undefined, {
    markup: { contentMediaType: "text/markdown" },
  });
  assert.equal(rich?.title, markup);
});

test("record previews show fields declared as plain text but keep declared HTML out", () => {
  const data = { note: "<div>hello</div>", page: "<div>hello</div>" };
  const preview = buildRecordPreview("generic", data, undefined, undefined, [], undefined, {
    note: { contentMediaType: "text/plain; charset=utf-8" },
    page: { contentMediaType: "text/html" },
  });
  assert.deepEqual(preview?.fields?.map(field => field.name), ["note"]);
});

test("record previews keep messages that mention tags or code in ordinary text", () => {
  for (const comment of [
    "<Alice> hi there",
    "<task>summarize this</task>",
    "const x = 5 is that ok",
    "var total = 3; why",
    "/* comment */ text",
    "<div class='x'> why is this broken?",
  ]) {
    const preview = buildRecordPreview("generic", { comment });
    assert.deepEqual(preview?.fields?.map(field => field.value), [comment]);
  }
});

test("a preview carries exactly one longer title copy, for the winning field, and none when the compact text is whole", () => {
  const long = Array.from({ length: 43 }, () => "garden").join(" ");
  const preview = buildRecordPreview("generic", { title: long, subject: long, description: long });
  const copies = [preview?.rowTitle, preview?.rowTitleFields, preview?.rowBodyFirstLine].filter(copy => copy !== undefined);
  assert.equal(copies.length, 1, `expected one longer title copy, got ${copies.length}`);
  assert.deepEqual(preview?.rowTitleFields, { title: long }, "the copy is for the field that names the row");
  const whole = buildRecordPreview("generic", { title: "Short title", subject: "Also short" });
  assert.equal(whole?.rowTitle, undefined);
  assert.equal(whole?.rowTitleFields, undefined);
  assert.equal(whole?.rowBodyFirstLine, undefined);
});

test("a rejected first title-like field does not block a longer second field", () => {
  const subject = Array.from({ length: 43 }, () => "garden").join(" ");
  assert.equal(subject.length, 300);
  const preview = buildRecordPreview("generic", { title: "https://example.com/frost", subject });
  assert.equal(preview?.rowTitle, undefined);
  assert.equal(preview?.rowBodyFirstLine, undefined);
  assert.equal(preview?.rowTitleFields?.subject, subject);
});
