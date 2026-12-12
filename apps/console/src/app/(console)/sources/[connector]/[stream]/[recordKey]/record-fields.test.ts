// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { recordDateText, recordFieldEntries } from "./record-fields.ts";
test("encoding fields stay out of the readable record", () => {
  assert.deepEqual(recordFieldEntries({ charset: "UTF-8", subject: "Library hours" }, []), [["subject", "Library hours"]]);
});

test("conversation fields omit empty flags, counts and mailbox labels", () => {
  const data = { subject: "Plans", participant_emails: ["alex@example.test"], message_count: 2, labels: ["\\Inbox"], unread_count: 0, flagged_count: 0, has_attachments: false };
  assert.deepEqual(recordFieldEntries(data, [], undefined, "Plans", undefined, true), [["participant_emails", ["alex@example.test"]], ["message_count", 2]]);
  assert.ok(recordFieldEntries(data, []).some(([name]) => name === "has_attachments"));
});

test("record fields follow schema order with naming fields first and no empty fields or identifiers", () => {
  assert.deepEqual(recordFieldEntries({ id: "private", blank: "", missing: null, tags: [], title: "Portal", playtime: 0, enabled: false, note: "Two\nlines" }, [{ name: "title", role: "primary-title" }], { note: {}, playtime: {}, title: {}, enabled: {} }), [["title", "Portal"], ["note", "Two\nlines"], ["playtime", 0], ["enabled", false]]);
});


test("the field that repeats the record name is omitted", () => {
  assert.deepEqual(recordFieldEntries({ name: "Portal 1", playtime_forever: 60 }, [], undefined, "Portal 1"), [["playtime_forever", 60]]);
});

test("declared dates and event times use the record's human time, not raw ISO", async () => {
  const { recordDateText } = await import("./record-fields.ts");
  const value = "2026-11-28T12:00:00Z";
  const now = Date.parse("2026-11-28T13:00:00Z");
  assert.equal(recordDateText(value, {format: "date-time"}, undefined, now, 0, "en-US"), "1 hour ago");
  assert.equal(recordDateText(value, undefined, "event-time", now, 0, "en-US"), "1 hour ago");
  assert.equal(recordDateText(value, {}, undefined, now, 0, "en-US"), null);
  assert.equal(recordDateText("broken", {format: "date-time"}, undefined, now, 0, "en-US"), null);
});

test("the time already shown in the heading is not repeated among fields", () => {
  assert.deepEqual(recordFieldEntries({subject: "Hi", sent_at: "2026-11-28T12:00:00Z", received_at: "2026-11-29T12:00:00Z"}, [], undefined, "Hi", "sent_at"), [["received_at", "2026-11-29T12:00:00Z"]]);
});
test("date-only schema values use the console date formatter", () => {
  assert.equal(recordDateText("2026-01-15", {format:"date"}, undefined, Date.parse("2026-11-28T13:00:00Z"), 0, "en-US"), "Jan\u00a015");
});

test("zoned fields use the viewer’s clock and wall times keep their written clock", () => {
  const now = Date.UTC(2026, 11, 12);
  const schema = { format: "date-time" };
  assert.equal(recordDateText("2026-11-25T00:30:00", schema, undefined, now, "America/Chicago", "en-US"), "Nov\u00a025, 12:30\u00a0AM");
  assert.equal(recordDateText("2026-11-25T00:30:00Z", schema, undefined, now, "America/Chicago", "en-US"), "Nov\u00a024, 6:30\u00a0PM");
});

test("machine enum values stay in technical details while free text and readable choices stay on the record", () => {
  const data = { body_source: "text_plain", size: "large", comment: "text_plain" };
  const properties = { body_source: { enum: ["text_plain", "text_html"] }, size: { enum: ["small", "large"] } };
  assert.deepEqual(recordFieldEntries(data, [], properties), [["size", "large"], ["comment", "text_plain"]]);
});

test("only page code is removed from readable text fields", () => {
  const data = {
    markup: "  <!doctype html><html><body>Imported page</body></html>",
    script: "/* Imported script */\n(function () { return 1; })();",
    minified: "window.pageData={ready:true};",
    markdown: "<details>Imported rich text</details>",
    prose: "See https://example.test/guide#start for the steps.",
    url: "https://example.test/guide#start",
    handle: "alex.rivera",
  };
  const properties = {
    markdown: { type: "string", contentMediaType: "text/markdown" },
    url: { title: "Link", type: ["string", "null"], format: "uri" },
  };
  assert.deepEqual(recordFieldEntries(data, [], properties), [
    ["markdown", data.markdown], ["url", data.url], ["prose", data.prose], ["handle", data.handle],
  ]);
});

test("a line comment must be followed by page code before the field is set aside", () => {
  const data = {
    code: "// Page loader\n// Generated source\nwindow.pageData={ready:true};",
    prose: "// Note from the archive\nPlease bring a copy.",
    path: "/guide/start",
    address: "//example.test/guide",
  };
  assert.deepEqual(recordFieldEntries(data, []), [
    ["prose", data.prose], ["path", data.path], ["address", data.address],
  ]);
});

test("a field declared as plain text stays readable even when it looks like page code", () => {
  const data = {
    doctype: "<!doctype html> is how a page starts",
    declaration: "<?xml version=\"1.0\"?> opens an XML file",
    tagged: "<div>hello</div>",
    page: "<!doctype html><html><body>Imported page</body></html>",
  };
  const plain = { type: "string", contentMediaType: "text/plain" };
  assert.deepEqual(
    recordFieldEntries(data, [], { doctype: plain, declaration: plain, tagged: plain }),
    [["doctype", data.doctype], ["declaration", data.declaration], ["tagged", data.tagged]],
  );
  assert.deepEqual(recordFieldEntries(data, []), []);
});

test("the declared media type ignores case and parameters, and only plain text and markdown are exempt", () => {
  const data = { a: "<div>hello</div>", b: "<div>hello</div>", c: "<div>hello</div>", d: "<div>hello</div>" };
  const properties = {
    a: { contentMediaType: "text/plain; charset=utf-8" },
    b: { contentMediaType: "Text/Plain" },
    c: { contentMediaType: "text/html" },
    d: { contentMediaType: "text/html; charset=utf-8" },
  };
  assert.deepEqual(recordFieldEntries(data, [], properties).map(([name]) => name), ["a", "b"]);
});
