// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mock, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { chatgptStreams } from "../../../../sources/lib/reading-view-fixture.ts";
import { READING_PAGE_SIZE } from "../../../../sources/lib/reading-view.ts";

// Risks: a conversation's page shows raw fields and no conversation; a message's page shows raw
// fields instead of the message in its conversation; a long conversation loads whole.
// Oracle: the markup a person reads, and the reads the page makes.

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module(new URL("../../../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});
mock.module(new URL("../../../../history/server-day.ts", import.meta.url).href, { namedExports: { readPersonLanguage: async () => "en-US", readPersonOffset: async () => 0, readPersonZone: async () => 0 } });

// The pinned ChatGPT manifest with the declarations the connector repo still has to add.
const manifest = { streams: chatgptStreams() };
let manifestStreams = manifest.streams;
const TOTAL = 5000;
const at = (n: number) => new Date(Date.UTC(2026, 11, 4, 0, 0, n)).toISOString();
const conversation = {
  data: { create_time: at(0), current_node: "43ec1ea4-node", id: "conv-big", is_archived: false, model_counts: { "gpt-x": 2 }, title: "Whey isolate deals", update_time: at(TOTAL) },
  emitted_at: at(TOTAL), id: "conv-big", object: "record", stream: "conversations", warnings: [],
};
const untitled = { ...conversation, id: "conv-untitled", data: { ...conversation.data, id: "conv-untitled", title: null } };
const untitledEmpty = { ...untitled, id: "conv-untitled-empty", data: { ...untitled.data, id: "conv-untitled-empty" } };
const messages = [
  { content: "", create_time: null, role: "system" },
  // user, assistant, then two tool steps, repeating; every tenth row is an empty tool row.
  ...Array.from({ length: TOTAL }, (_, n) => ({ content: n % 10 === 9 ? "" : `message-number-${n}`, create_time: at(n + 1), role: ["user", "assistant", "tool", "tool"][n % 4] })),
].map((data, n) => ({
  data: { ...data, children_ids: ["x"], conversation_id: "conv-big", id: `conv-big:node-${n}`, node_id: `node-${n}`, on_current_branch: true },
  emitted_at: at(TOTAL), id: `conv-big:node-${n}`, object: "record", stream: "messages", warnings: [],
}));
messages.push({
  data: { ...messages[1]!.data, conversation_id: untitled.id, content: "Text in an untitled session", id: "untitled-first", node_id: "untitled-first" },
  emitted_at: at(TOTAL), id: "untitled-first", object: "record", stream: "messages", warnings: [],
});
// A regenerated reply: in the conversation, off the path read.
messages.push({
  data: { children_ids: [], content: "regenerated-reply-text", conversation_id: "conv-big", create_time: at(40), id: "conv-big:alt-1", node_id: "alt-1", on_current_branch: false, role: "assistant" },
  emitted_at: at(TOTAL), id: "conv-big:alt-1", object: "record", stream: "messages", warnings: [],
});
// A conversation whose opened message sits in a run of one timestamp longer than the scan reaches:
// twenty earlier, four hundred at one time, then a hundred more.
const tieConversation = { ...conversation, data: { ...conversation.data, id: "conv-tie", title: "Long tie" }, id: "conv-tie" };
const tieTime = at(9000);
const tieRows = [
  ...Array.from({ length: 20 }, (_, n) => ({ id: `conv-tie:a-${String(n).padStart(3, "0")}`, time: at(8000 + n) })),
  ...Array.from({ length: 400 }, (_, n) => ({ id: `conv-tie:b-${String(n).padStart(3, "0")}`, time: tieTime })),
  ...Array.from({ length: 100 }, (_, n) => ({ id: `conv-tie:c-${String(n).padStart(3, "0")}`, time: at(9100 + n) })),
];
for (const [n, row] of tieRows.entries()) {
  messages.push({
    data: { children_ids: ["x"], content: `text-${row.id}`, conversation_id: "conv-tie", create_time: row.time, id: row.id, node_id: `tie-${n}`, on_current_branch: true, role: n % 2 ? "assistant" : "user" },
    emitted_at: at(TOTAL), id: row.id, object: "record", stream: "messages", warnings: [],
  });
}
// Messages the reading view cannot draw: attachments only (no text), no time, and one the ordered read
// does not return although it is on the path.
const onPath = { children_ids: ["x"], conversation_id: "conv-big", on_current_branch: true };
const extra = [
  { ...onPath, content: " \n ", create_time: new Date(Date.UTC(2026, 11, 4, 0, 0, 100, 500)).toISOString(), id: "conv-big:attach-1", node_id: "attach-1", role: "user" },
  { ...onPath, content: "no time", create_time: null, id: "conv-big:notime-1", node_id: "notime-1", role: "user" },
  { children_ids: ["x"], content: "ghost-text", conversation_id: "conv-tie", create_time: at(20000), id: "conv-tie:z-ghost", node_id: "ghost", on_current_branch: true, role: "user" },
];
const hiddenFromQueries = new Set(["conv-tie:z-ghost"]);
let cursorPolicy: { primaryKey?: string[]; orderField?: string; allowKey?: boolean; allowOrder?: boolean } = {};
let moveDuringPrefixRead = false;
for (const data of extra) messages.push({ data, emitted_at: at(TOTAL), id: data.id, object: "record", stream: "messages", warnings: [] });
// A conversation whose messages all have blank bodies: the reading view has nothing to read in it.
const conversationBlank = { ...conversation, data: { ...conversation.data, id: "conv-blank", title: "Attachments only" }, id: "conv-blank" };
for (let n = 0; n < 3; n++) {
  const id = `conv-blank:node-${n}`;
  messages.push({ data: { children_ids: ["x"], content: n === 1 ? null : " \n ", conversation_id: "conv-blank", create_time: at(100 + n), id, node_id: `node-${n}`, on_current_branch: true, role: "user" } as never, emitted_at: at(TOTAL), id, object: "record", stream: "messages", warnings: [] });
}
// Gmail as shipped plus the thread relation the connector repo is proposing (#770): a message belongs to a thread.
const gmailStreams = (JSON.parse(readFileSync(new URL("../../../../../../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/gmail/manifest.json", import.meta.url), "utf8")) as { streams: { name: string; relationships?: unknown[] }[] }).streams
  .map((stream) => stream.name === "messages" ? { ...stream, relationships: [...(stream.relationships ?? []), { name: "thread", stream: "threads", foreign_key: "thread_id", cardinality: "has_one" }] } : stream) as unknown as typeof manifest.streams;
const gmailRecord = (id: string, stream: string, data: Record<string, unknown>) => ({ data: { id, ...data }, emitted_at: at(TOTAL), id, object: "record", stream, warnings: [] });
messages.push(
  gmailRecord("gt-1", "threads", { subject: "Dinner on Friday?", last_message_date: at(50) }) as never,
  gmailRecord("gm-1", "messages", { thread_id: "gt-1", subject: "Dinner on Friday?", received_at: at(40), from_name: "Ada" }) as never,
  gmailRecord("gm-2", "messages", { thread_id: "gt-1", subject: "", received_at: at(41), from_name: "Ada" }) as never,
);
// Later starts at the last drawn row. A whole next window can be blank even though text follows.
const conversationBlankSpan = { ...conversation, data: { ...conversation.data, id: "conv-blank-span", title: "Reading across a blank stretch" }, id: "conv-blank-span" };
for (let n = 1; n <= 80; n++) {
  const id = `conv-blank-span:node-${n}`;
  messages.push({
    data: { children_ids: [], content: n < 40 ? `opening-message-${n}` : n === 80 ? "Readable after the blanks" : "", conversation_id: "conv-blank-span", create_time: at(n), id, node_id: `blank-span-${n}`, on_current_branch: true, role: "user" },
    emitted_at: at(TOTAL), id, object: "record", stream: "messages", warnings: [],
  });
}
const newestConversation = { ...conversation, id: "conv-newest", data: { ...conversation.data, id: "conv-newest" } };
const newestBlank = { ...conversation, id: "conv-newest-blank", data: { ...conversation.data, id: "conv-newest-blank" } };
for (const session of [newestConversation, newestBlank]) {
  for (let index = 0; index < 82; index += 1) {
    const id = `${session.id}-${String(index).padStart(2, "0")}`;
    messages.push({
      ...messages[1]!, id,
      data: {
        ...messages[1]!.data, id, conversation_id: session.id, create_time: at(1), role: "user",
        content: session === newestBlank && index >= 42 ? "" : `ordered-${id}`,
      },
    });
  }
}
let onMessageMetadata: (() => Promise<void>) | undefined;
let onMessageRecord: ((id: string) => Promise<void> | undefined) | undefined;
let onReadingQuery: ((options: { cursor?: string; order?: "asc" | "desc"; signal?: AbortSignal }) => Promise<void> | undefined) | undefined;
const opaquePages = new Map<string, [string, string, string]>();
const blankWalks = ["blank-within-budget", "blank-beyond-budget"].map(id => ({
  ...conversation, id, data: { ...conversation.data, id },
}));
for (const [session, blankPages] of [[blankWalks[0]!, 2], [blankWalks[1]!, 9]] as const) {
  const blank = blankPages * READING_PAGE_SIZE;
  const contentEnd = blank + READING_PAGE_SIZE + 3;
  for (let n = 0; n < contentEnd + blank; n++) {
    const id = `private-position-${String(n).padStart(4, "0")}`;
    const content = n >= blank && n < contentEnd ? `walk-message-${n}` : "";
    messages.push({
      ...messages[1]!, id: `${session.id}:${id}`,
      data: { ...messages[1]!.data, id, create_time: at(1), role: "user", conversation_id: session.id, content },
    });
  }
}
const people = [
  { ...conversation, stream: "participants", id: "xy", data: { id: "xy", name: "Ada Sender" } },
  { ...conversation, stream: "participants", id: "nt", data: { id: "nt", name: " " } },
  { ...conversation, stream: "participants", id: "user", data: { id: "user", name: "Wrong Sender" } },
];
const peopleReads: string[][] = [];
let peoplePolicy: "allow" | "hidden" | "denied" = "allow";
let peopleReadFails = false;
let holdPeopleRead: ((signal?: AbortSignal) => void) | null = null;
const fileChildren = [
  { ...conversation, stream: "files", id: "file-a", data: { message_key: "conv-blank:node-0", label: "sunset.jpg", stored: { blob_id: "private-blob-a" } } },
  ...Array.from({ length: 3 }, (_, i) => ({
    ...conversation, stream: "files", id: `file-b-${i}`, data: { message_key: "conv-blank:node-1", label: null, stored: { blob_id: `private-blob-b-${i}` } },
  })),
  { ...conversation, stream: "files", id: "file-c", data: { message_key: "conv-blank:node-2", label: "pending.jpg", stored: null } },
];
const fileReads: string[] = [];
let filePolicy: "all" | "no-name" | "no-blob" | "no-link" | "denied" = "all";
let holdFileRead: ((signal?: AbortSignal) => void) | null = null;
const queries: { filter?: Record<string, string>; limit?: number; range?: unknown; order?: string }[] = [];
class OwnerRecordHandleUnavailableError extends Error {}
class OwnerRecordConnectionEndedError extends Error {}

mock.module(new URL("../../../../sources/connection-route.ts", import.meta.url).href, {
  namedExports: {
    connectorInstanceIdForConnection: () => "inst-1",
    resolveConnectionForRecordsRoute: async () => ({ connection_id: "cin_1", connector_display_name: "ChatGPT", connector_id: "c", display_name: null }),
  },
});
mock.module(new URL("../../../../lib/rs-client.ts", import.meta.url).href, {
  namedExports: {
    getRecord: async (_c: string, stream: string, id: string) => {
      if (stream === "messages") await onMessageRecord?.(id);
      if (id === "retry record") throw new OwnerRecordHandleUnavailableError();
      const found = (stream === "conversations" ? [conversation, tieConversation, conversationBlank, conversationBlankSpan, untitled, untitledEmpty, newestConversation, newestBlank, ...blankWalks] : messages).find((record) => record.id === id);
      if (!found) throw Object.assign(new Error("not found"), { name: "ResourceServerHttpError", status: 404 });
      return found;
    },
    OwnerRecordConnectionEndedError,
    OwnerRecordHandleUnavailableError,
    getStreamMetadata: async (_c: string, stream: string) => {
      if (stream === "messages") await onMessageMetadata?.();
      if (stream === "files") {
        if (filePolicy === "denied") throw new Error("not allowed");
        return { field_capabilities: {
          label: { role: "primary-title", granted: filePolicy !== "no-name" },
          message_key: { granted: filePolicy !== "no-link" },
          stored: { schema: { properties: { blob_id: { type: "string" } } }, granted: filePolicy !== "no-blob" },
        } };
      }
      if (stream === "participants") {
        if (peoplePolicy === "denied") throw new Error("not allowed");
        return { field_capabilities: { name: { role: "primary-title", granted: peoplePolicy === "allow" } } };
      }
      return stream === "conversations"
      ? { expand_capabilities: [], field_capabilities: { title: { granted: true, role: "primary-title", type: "text" } } }
      : {
          cursor_field: cursorPolicy.orderField ?? "create_time",
          expand_capabilities: [],
          field_capabilities: {
            conversation_id: { granted: true },
            id: { granted: cursorPolicy.allowKey !== false },
            create_time: { granted: cursorPolicy.allowOrder !== false },
          },
          primary_key: cursorPolicy.primaryKey ?? ["id"],
        };
    },
    listConnectorManifests: async () => [{ connector_id: "c", streams: manifestStreams }],
    queryRecords: async (_c: string, stream: string, options: { cursor?: string; filter?: Record<string, string>; limit?: number; order?: "asc" | "desc"; range?: Record<string, { gte?: string; lt?: string }>; recordKeys?: readonly string[]; signal?: AbortSignal }) => {
      if (stream === "files") {
        const key = options.filter?.message_key;
        assert.ok(key);
        fileReads.push(key);
        if (holdFileRead) {
          holdFileRead(options.signal);
          return new Promise<never>(() => {});
        }
        return { data: fileChildren.filter(file => file.data.message_key === key), has_more: false, object: "list", warnings: [] };
      }
      if (stream === "participants") {
        peopleReads.push([...(options.recordKeys ?? [])]);
        if (peopleReadFails) throw new Error("source offline");
        if (holdPeopleRead) {
          holdPeopleRead(options.signal);
          return new Promise<never>(() => {});
        }
        return { data: people.filter(person => options.recordKeys?.includes(person.id)), has_more: false, object: "list", warnings: [] };
      }
      await onReadingQuery?.(options);
      queries.push({ filter: options.filter, limit: options.limit, range: options.range, order: options.order });
      let rows = messages.filter((m) => m.data.conversation_id === options.filter?.conversation_id && typeof m.data.create_time === "string");
      rows = rows.filter((m) => !hiddenFromQueries.has(m.id));
      if (options.filter?.on_current_branch) rows = rows.filter((m) => String(m.data.on_current_branch) === options.filter?.on_current_branch);
      const bounds = options.range?.create_time;
      if (bounds) rows = rows.filter((m) => (bounds.gte === undefined || (m.data.create_time as string) >= bounds.gte) && (bounds.lt === undefined || (m.data.create_time as string) < bounds.lt));
      const order = (a: { id: string; data: Record<string, unknown> }, b: { id: string; data: Record<string, unknown> }) => String(a.data.create_time).localeCompare(String(b.data.create_time)) || a.id.localeCompare(b.id);
      rows = [...rows].sort(order);
      if (options.order === "desc") rows = [...rows].reverse();
      // A keyset cursor, as the server issues: the last record's order value and id, and the query it belongs to.
      const query = JSON.stringify([options.filter, options.range ?? null, options.order]);
      let start = 0;
      if (options.cursor) {
        const [time, id, issuedFor] = opaquePages.get(options.cursor) ??
          JSON.parse(Buffer.from(options.cursor, "base64url").toString()) as [string, string, string];
        if (issuedFor !== query) throw Object.assign(new Error("cursor does not match this query"), { name: "ResourceServerHttpError", status: 400 });
        const after = rows.findIndex((m) => (options.order === "desc" ? -1 : 1) * order(m, { data: { create_time: time }, id }) > 0);
        start = after < 0 ? rows.length : after;
      }
      const limit = options.limit ?? 50;
      const more = start + limit < rows.length;
      const data = rows.slice(start, start + limit);
      const first = data[0];
      if (moveDuringPrefixRead && !options.cursor && limit === READING_PAGE_SIZE - 1 && first) {
        data[0] = { ...first, data: { ...first.data, create_time: at(123) } };
      }
      const lastRow = data.at(-1);
      let next_cursor: string | undefined;
      if (more && lastRow) {
        const position: [string, string, string] = [lastRow.data.create_time!, lastRow.id, query];
        if (options.filter?.conversation_id?.startsWith("blank-")) {
          next_cursor = `pdc_${String(opaquePages.size + 1).padStart(32, "0")}`;
          opaquePages.set(next_cursor, position);
        } else {
          next_cursor = Buffer.from(JSON.stringify(position)).toString("base64url");
        }
      }
      return { data, has_more: more, next_cursor, object: "list", warnings: [] };
    },
  },
});

async function render(stream: string, recordKey: string, searchParams: Record<string, string | string[]> = {}) {
  const { default: Page } = await import("./page.tsx");
  const element = await Page({ params: Promise.resolve({ connector: "cin_1", recordKey, stream }), searchParams: Promise.resolve(searchParams) });
  return renderToStaticMarkup(element as React.ReactElement);
}

test("the rendered missing-handle retry keeps only scalar reading keys on the record route", async () => {
  const html = await render("conversations", "retry%20record", {
    around: "m/1?x=2",
    cursor: ["cursor-one", "cursor-two"],
    from: "range+1",
    own: "1",
    technical: "1",
    redirect: "https://elsewhere.invalid/",
  });
  const href = html.match(/<a href="([^"]+)">Try again<\/a>/)?.[1];
  assert.ok(href);
  assert.ok(href.startsWith("/data-sources/"));
  const retry = new URL(href.replaceAll("&amp;", "&"), "https://console.invalid");
  assert.equal(retry.origin, "https://console.invalid");
  assert.equal(retry.pathname, "/data-sources/cin_1/conversations/retry%20record");
  assert.deepEqual([...retry.searchParams], [
    ["technical", "1"], ["around", "m/1?x=2"], ["from", "range+1"], ["own", "1"],
  ]);
});

test("a repeated around value does not prevent a message redirecting to its reader", async () => {
  const id = "conv-big:node-4322";
  await assert.rejects(render("messages", id, { around: ["stale", "other"] }), (error: { digest?: string }) => {
    assert.match(String(error.digest), /NEXT_REDIRECT/);
    assert.ok(String(error.digest).includes("/data-sources/cin_1/conversations/conv-big?around=conv-big%3Anode-4322"));
    return true;
  });
});

test("a message opens inside its conversation, at that message", async () => {
  queries.length = 0;
  await assert.rejects(render("messages", "conv-big:node-4322"), (error: { digest?: string }) => {
    assert.match(String(error.digest), /NEXT_REDIRECT/);
    assert.ok(String(error.digest).includes("/data-sources/cin_1/conversations/conv-big?around=conv-big%3Anode-4322"));
    return true;
  });
});

test("a message off the path read stays on its own page, with a link to the conversation", async () => {
  queries.length = 0;
  const html = await render("messages", "conv-big:alt-1");
  assert.ok(html.includes("regenerated-reply-text"));
  assert.match(html, /<a [^>]*href="\/data-sources\/cin_1\/conversations\/conv-big"[^>]*>[\s\S]*?Open the conversation/);
  assert.equal(queries.length, 0);
  // The same message on the path is read inside its conversation, so it has no such link.
  await assert.rejects(render("messages", "conv-big:node-4322"), (error: { digest?: string }) => /NEXT_REDIRECT/.test(String(error.digest)));
});

test("an off-path message renders its formatted text on its own record page", async () => {
  const row = messages.find(message => message.id === "conv-big:alt-1")!;
  const original = row.data.content;
  row.data.content = "Use **this** first.";
  try {
    const html = await render("messages", row.id);
    assert.match(html, /<h1[^>]*>Use this first\.<\/h1>/);
    assert.match(html, /Use <strong>this<\/strong> first/);
  } finally {
    row.data.content = original;
  }
});

test("a conversation page reads the conversation, with the fields nobody named folded under Details", async () => {
  queries.length = 0;
  const html = await render("conversations", "conv-big", { start: "1" });
  assert.ok(html.includes("Whey isolate deals"));
  assert.ok(html.includes("message-number-0<") && html.includes("message-number-37<"));
  assert.ok(!html.includes("message-number-60<"));
  // The person is You and the service is the source's name, each with the time the shipped manifest declares
  // (create_time is its event time); the words User and Assistant are never printed.
  assert.ok(html.includes(">You · <time") && html.includes(">ChatGPT · <time"));
  assert.ok(!html.includes("User") && !html.includes("Assistant") && !html.includes("System"));
  // Two tool rows between messages are one quiet line that holds them; a run with one empty row is "1 step".
  assert.ok(html.includes("2 steps not shown") && html.includes("1 step not shown"));
  assert.ok(html.indexOf("2 steps not shown") < html.indexOf("message-number-2<") && html.indexOf("message-number-2<") < html.indexOf("</details>"));
  assert.ok(!html.includes("message-number-9<"));
  // Raw fields sit under one fold, after the conversation.
  const fold = html.lastIndexOf("<details");
  assert.ok(fold > html.indexOf("message-number-37<"));
  assert.ok(html.indexOf(">Details<") > fold);
  assert.ok(!html.includes("Other details"));
  // Details keeps dates and a yes/no value read as Yes or No; an identifier and a structured value are left to the technical details page.
  // The declared event time (update_time) is the date under the title, so Details does not repeat it.
  assert.ok(html.indexOf("Create time") > fold && !html.includes("Update time"));
  assert.ok(!html.includes("Copied on"));
  assert.ok(/Archived<[\s\S]*?>No</.test(html.slice(fold)) && !html.includes("Is archived") && !html.includes(">false<"));
  assert.ok(!html.includes("Current node") && !html.includes("43ec1ea4") && !html.includes("Model counts") && !html.includes("gpt-x"));
  assert.ok(html.indexOf("Technical details") > fold);
});

test("the conversation renders strong formatting while an explicit plain body stays literal", async () => {
  const row = messages[2]!;
  const original = row.data.content;
  row.data.content = "# Workshop notes\nUse **this** first.";
  try {
    let html = await render("conversations", "conv-big", { start: "1" });
    assert.match(html, /<h2>Workshop notes<\/h2>/);
    assert.match(html, /Use <strong>this<\/strong> first/);
    const streams = chatgptStreams();
    const content = streams.find(stream => stream.name === "messages")?.schema?.properties?.content;
    assert.ok(content);
    Object.assign(content, { contentMediaType: "text/plain" });
    manifestStreams = streams;
    html = await render("conversations", "conv-big", { start: "1" });
    assert.match(html, /# Workshop notes\s+Use \*\*this\*\* first/);
  } finally {
    row.data.content = original;
    manifestStreams = manifest.streams;
  }
});

test("a manifest with no actor classes tidies readable senders and leaves steps unfolded", async () => {
  manifestStreams = chatgptStreams({ actorValues: false });
  const row = messages[2]!;
  const actor = row.data.role;
  row.data.role = "\uFEFFada";
  try {
    const html = await render("conversations", "conv-big", { start: "1" });
    assert.ok(html.includes("message-number-0") && html.includes("message-number-2"));
    // The rejected sender keeps its date alone. Other rows show the tidied sender before the date.
    assert.ok(!html.includes("reading__who\">You") && !html.includes("reading__who\">ChatGPT") && !html.includes("steps not shown"));
    assert.ok(html.includes('<p class="rr-g-reading__who"><time'));
    assert.match(html, /reading__who">User · <time/);
    assert.match(html, /reading__who">Tool · <time/);
    assert.doesNotMatch(html, /reading__who">Ada/);
  } finally {
    row.data.role = actor;
    manifestStreams = manifest.streams;
  }
});

test("a message deep in a long conversation shows a page around it and never the whole conversation", async () => {
  queries.length = 0;
  const html = await render("conversations", "conv-big", { around: "conv-big:node-4322" });
  assert.ok(html.includes("message-number-4321"));
  assert.ok((html.match(/<li /g) ?? []).length <= 40);
  assert.ok(html.includes("Earlier messages") && html.includes("Later messages"));
  assert.equal((html.match(/data-focus/g) ?? []).length, 1);
  assert.ok(queries.length <= 2 && queries.every((query) => (query.limit ?? 0) <= 40));
});

test("a manifest that declares no author on its children leaves both pages as they were", async () => {
  const withoutAuthor = chatgptStreams();
  const childProperties = withoutAuthor.find((stream) => stream.name === "messages")?.schema?.properties;
  assert.ok(childProperties);
  delete childProperties.role?.x_pdpp_role;
  manifestStreams = withoutAuthor;
  try {
    queries.length = 0;
    const parent = await render("conversations", "conv-big", { start: "1" });
    assert.ok(!parent.includes("message-number-0"));
    assert.ok(!parent.includes("<details") && !parent.includes("Later messages"));
    assert.ok(parent.includes("Current node"));
    // The message is not sent into a conversation either: its own page is drawn.
    const child = await render("messages", "conv-big:node-4322");
    assert.ok(child.includes("message-number-4321"));
    assert.equal(queries.length, 0);
  } finally {
    manifestStreams = manifest.streams;
  }
});

test("a manifest with no reading-path field still reads the conversation, without a path filter", async () => {
  manifestStreams = chatgptStreams({ readingPath: false });
  try {
    queries.length = 0;
    const html = await render("conversations", "conv-big", { start: "1" });
    assert.ok(html.includes("message-number-0"));
    assert.deepEqual(queries[0]?.filter, { conversation_id: "conv-big" });
  } finally {
    manifestStreams = manifest.streams;
  }
});

const texts = (html: string) => [...html.matchAll(/text-(conv-tie:[abc]-\d+)</g)].map((match) => match[1]);
const laterParams = (html: string) => {
  const href = /href="([^"]*cursor=[^"]*)"/.exec(html)?.[1]?.replaceAll("&amp;", "&");
  assert.ok(href, "a later page is offered");
  return Object.fromEntries(new URL(href, "http://x").searchParams);
};

function readingLink(html: string, label: string) {
  const anchors = [...html.matchAll(/<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)];
  const link = anchors.find(([, , contents]) => contents?.includes(label))?.[1];
  assert.ok(link, label);
  return Object.fromEntries(new URL(link.replaceAll("&amp;", "&"), "http://x").searchParams);
}

const orderedIds = (html: string, conversationId: string) =>
  [...html.matchAll(/ordered-(conv-newest(?:-blank)?-\d+)</g)].map(([, id]) => id!).filter(id => id.startsWith(`${conversationId}-`));
const expectedIds = (conversationId: string, start: number, end: number) =>
  Array.from({ length: end - start }, (_, index) => `${conversationId}-${String(start + index).padStart(2, "0")}`);

test("a long chat opens at its newest page and both directions page through tied times exactly once", async () => {
  queries.length = 0;
  const id = newestConversation.id;
  const latest = await render("conversations", id);
  assert.deepEqual(orderedIds(latest, id), expectedIds(id, 42, 82));
  assert.deepEqual(queries.map(query => query.order), ["desc"]);
  assert.doesNotMatch(latest, /far into/);
  const previous = await render("conversations", id, readingLink(latest, "Earlier messages"));
  const oldest = await render("conversations", id, readingLink(previous, "Earlier messages"));
  assert.deepEqual([...orderedIds(oldest, id), ...orderedIds(previous, id), ...orderedIds(latest, id)], expectedIds(id, 0, 82));

  const first = await render("conversations", id, readingLink(latest, "Read the conversation from the start"));
  const second = await render("conversations", id, readingLink(first, "Later messages"));
  const last = await render("conversations", id, readingLink(second, "Later messages"));
  assert.deepEqual([...orderedIds(first, id), ...orderedIds(second, id), ...orderedIds(last, id)], expectedIds(id, 0, 82));
});

test("a short chat still starts with its first message", async () => {
  const html = await render("conversations", untitled.id);
  assert.match(html, /Text in an untitled session/);
  assert.doesNotMatch(html, /Earlier messages|Later messages|from the start/);
});

test("a blank latest page reads one earlier page and keeps the start reachable", async () => {
  queries.length = 0;
  const id = newestBlank.id;
  const html = await render("conversations", id);
  assert.deepEqual(orderedIds(html, id), expectedIds(id, 2, 42));
  assert.deepEqual(queries.map(query => query.order), ["desc", "desc"]);
  assert.deepEqual(readingLink(html, "Read the conversation from the start"), { start: "1" });
});

test("a blank terminal row uses a cursor for the last drawn row, without skipping the next message", async () => {
  queries.length = 0;
  const html = await render("conversations", "conv-big", { start: "1" });
  const params = laterParams(html);
  assert.deepEqual(queries.map(query => query.limit), [READING_PAGE_SIZE, READING_PAGE_SIZE - 1]);
  assert.match(html, />message-number-38</);
  assert.ok(params.cursor, "the next page has an authorized continuation");
  const continued = await render("conversations", "conv-big", params);
  assert.match(continued, />message-number-40</);
  assert.doesNotMatch(continued, />message-number-38</);
});

test("Later crosses a blank window and reaches the next message", async () => {
  const first = await render("conversations", "conv-blank-span", { start: "1" });
  assert.match(first, />opening-message-39</);
  assert.doesNotMatch(first, /Readable after the blanks/);
  const continued = await render("conversations", "conv-blank-span", laterParams(first));
  assert.match(continued, />Readable after the blanks</);
  assert.doesNotMatch(continued, />opening-message-39</);
});

test("both directions cross blank pages with a bounded scan and an opaque continuation", async (t) => {
  t.after(() => { cursorPolicy = {}; });
  cursorPolicy = { allowKey: false };
  for (const [session, blankPages] of [[blankWalks[0]!, 2], [blankWalks[1]!, 9]] as const) {
    const expected = Array.from({ length: READING_PAGE_SIZE + 3 }, (_, n) => blankPages * READING_PAGE_SIZE + n);
    for (const backwards of [true, false]) {
      let params: Record<string, string> = backwards ? {} : { start: "1" };
      const seen: number[][] = [];
      for (let page = 0; page < 7; page++) {
        queries.length = 0;
        const html = await render("conversations", session.id, params);
        const matches = [...html.matchAll(/>walk-message-(\d+)</g)].map(match => Number(match[1]));
        seen.push(matches);
        assert.ok(queries.length <= 8);
        if (page === 0) {
          assert.equal(matches.length === 0, blankPages > 8);
          if (!matches.length) assert.doesNotMatch(html, /private-position-/);
        }
        const label = backwards ? "Earlier messages" : "Later messages";
        if (!html.includes(label)) break;
        params = readingLink(html, label);
        assert.match(params[backwards ? "before" : "cursor"] ?? "", /^pdc_[A-Za-z0-9_-]{32}$/);
      }
      assert.deepEqual((backwards ? seen.reverse() : seen).flat(), expected);
    }
  }
});

for (const phase of ["permissions", "opened message", "first page", "short forward page", "focused window"] as const) {
  test(`a late required ${phase} keeps the conversation visible`, async (t) => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const hold = () => {
      started.resolve();
      return release.promise;
    };
    t.after(() => {
      onMessageMetadata = undefined;
      onMessageRecord = undefined;
      onReadingQuery = undefined;
    });
    const focus = "conv-big:node-4322";
    switch (phase) {
      case "permissions":
        onMessageMetadata = hold;
        break;
      case "opened message":
        onMessageRecord = id => id === focus ? hold() : undefined;
        break;
      case "short forward page":
        onReadingQuery = ({ order }) => order === "asc" ? hold() : undefined;
        break;
      default:
        onReadingQuery = hold;
    }
    const focused = phase === "opened message" || phase === "focused window";
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const rendering = focused ? render("conversations", conversation.id, { around: focus }) : render("conversations", untitled.id);
    await Promise.race([started.promise, rendering.then(() => assert.fail("the required read did not start"))]);
    t.mock.timers.tick(1_100);
    await new Promise<void>(resolve => setImmediate(resolve));
    release.resolve();
    const html = await rendering;
    assert.match(html, focused ? /id="record-conv-big:node-4322"[^>]+data-focus/ : /Text in an untitled session/);
  });
}

test("names and files still load after a late first page", async (t) => {
  const original = manifestStreams;
  const message = messages.find(row => row.id === "conv-blank:node-0")!;
  const previousRole = message.data.role;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => {
    message.data.role = previousRole;
    manifestStreams = original;
    onReadingQuery = undefined;
  });
  message.data.role = "xy";
  manifestStreams = [
    ...original.map(stream => stream.name === "messages" ? {
      ...stream,
      relationships: [...(stream.relationships as unknown[]), {
        name: "participant", cardinality: "has_one", foreign_key: "role", stream: "participants",
      }],
    } : stream),
    { name: "participants", schema: { properties: { name: { x_pdpp_role: "primary-title" } } } },
    {
      name: "files",
      relationships: [{ stream: "messages", foreign_key: "message_key", cardinality: "has_one" }],
      schema: { properties: { message_key: { type: "string" }, label: { x_pdpp_role: "primary-title" } } },
    },
  ];
  onReadingQuery = () => {
    started.resolve();
    return release.promise;
  };
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const rendering = render("conversations", "conv-blank");
  await Promise.race([started.promise, rendering.then(() => assert.fail("the first page did not start"))]);
  t.mock.timers.tick(1_100);
  await new Promise<void>(resolve => setImmediate(resolve));
  release.resolve();
  const html = await rendering;
  assert.match(html, /Ada Sender/);
  assert.match(html, /sunset\.jpg/);
});

test("a slow page leaves a link from the last completed blank page", async (t) => {
  t.after(() => { onReadingQuery = undefined; });
  const started = Promise.withResolvers<AbortSignal | undefined>();
  onReadingQuery = ({ cursor, signal }) => {
    if (!cursor) return;
    started.resolve(signal);
    return new Promise<never>(() => {});
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const session = blankWalks[0]!;
  const rendering = render("conversations", session.id);
  const signal = await Promise.race([started.promise, rendering.then(() => assert.fail("the second page did not start"))]);
  t.mock.timers.tick(1_000);
  const resumed = readingLink(await rendering, "Earlier messages");
  assert.equal(signal?.aborted, true);
  onReadingQuery = undefined;
  t.mock.timers.reset();
  assert.match(await render("conversations", session.id, resumed), />walk-message-/);
});

for (const code of ["invalid_cursor", "record_list_timeout"]) {
  test(`an optional page refusal (${code}) keeps the last completed page and its link`, async (t) => {
    t.after(() => { onReadingQuery = undefined; });
    onReadingQuery = async ({ cursor }) => {
      if (cursor) throw Object.assign(new Error("page was refused"), { code });
    };
    const session = blankWalks[0]!;
    const html = await render("conversations", session.id);
    const link = readingLink(html, "Earlier messages");
    assert.match(link.before ?? "", /^pdc_[A-Za-z0-9_-]{32}$/);
    onReadingQuery = undefined;
    assert.match(await render("conversations", session.id, link), />walk-message-/);
  });
}

test("an expired link restarts a conversation in its original direction", async (t) => {
  t.after(() => { onReadingQuery = undefined; });
  const expired = "pdc_" + "x".repeat(32);
  onReadingQuery = async ({ cursor }) => {
    if (cursor === expired) throw Object.assign(new Error("cursor expired"), {
      status: 400, body: JSON.stringify({ error: { code: "invalid_cursor" } }),
    });
  };
  const { id } = newestConversation;
  assert.deepEqual(orderedIds(await render("conversations", id, { before: expired }), id), expectedIds(id, 42, 82));
  assert.deepEqual(orderedIds(await render("conversations", id, { cursor: expired, from: at(1) }), id), expectedIds(id, 0, 40));
});

test("a stale prefix retains the messages but offers the full list rather than a cursor", async () => {
  moveDuringPrefixRead = true;
  queries.length = 0;
  try {
    const html = await render("conversations", "conv-big", { start: "1" });
    assert.match(html, />message-number-38</);
    assert.match(html, /href="\/data-sources\/cin_1\/messages"/);
    assert.match(html, /Open the full list of messages/);
    assert.doesNotMatch(html, /cursor=|Later messages/);
    assert.deepEqual(queries.map(query => query.limit), [READING_PAGE_SIZE, READING_PAGE_SIZE - 1]);
  } finally {
    moveDuringPrefixRead = false;
  }
});

test("a withheld or unproven reading position is not sent as a browser continuation", async () => {
  for (const settings of [
    { allowKey: false },
    { allowOrder: false },
    { primaryKey: [] },
    { primaryKey: ["id", "undeclared_field"] },
    { orderField: "a_different_order" },
  ]) {
    cursorPolicy = settings;
    queries.length = 0;
    try {
      const html = await render("conversations", "conv-big", { start: "1" });
      assert.match(html, /message-number-38/);
      assert.match(html, /Open the full list of messages/);
      assert.doesNotMatch(html, /cursor=|Later messages/);
      assert.deepEqual(queries.map(query => query.limit), [READING_PAGE_SIZE], "no speculative reread with unproven fields");
    } finally {
      cursorPolicy = {};
    }
  }
});

test("a message past the scan is shown first and marked, then one line and a link to read from the start", async () => {
  const target = "conv-tie:b-399";
  const html = await render("conversations", "conv-tie", { around: target });
  assert.deepEqual(texts(html), [target]);
  assert.equal((html.match(/data-focus/g) ?? []).length, 1);
  assert.ok(html.indexOf(`text-${target}<`) < html.indexOf("This message is far into a long conversation."));
  assert.ok(html.indexOf("far into a long conversation") < html.indexOf("Read the conversation from the start"));
  // Nothing else is offered: no cursor was issued for this query, so there is no earlier or later page.
  assert.ok(!html.includes("Earlier messages") && !html.includes("Later messages"));
  assert.match(html, /<a [^>]*href="\/data-sources\/cin_1\/conversations\/conv-tie\?start=1"[^>]*>[\s\S]*?Read the conversation from the start/);
});

test("the reading notice and the link back to the parent use authored singulars", async () => {
  const singulars: Record<string, string> = { conversations: "exchange", messages: "entry" };
  manifestStreams = manifest.streams.map((stream) => {
    const singular = singulars[stream.name];
    const display = stream.display as { label?: string } | undefined;
    return singular ? { ...stream, display: { ...display, singular_label: singular } } : stream;
  });
  try {
    const reading = await render("conversations", "conv-tie", { around: "conv-tie:b-399" });
    const own = await render("messages", "conv-big:alt-1");
    const step = await render("messages", "conv-big:attach-1");
    assert.deepEqual([
      /This [^<]+/.exec(reading)?.[0],
      /Read the [^<]+ from the start/.exec(reading)?.[0],
      /Open the [^<]+/.exec(own)?.[0],
      /Open the [^<]+/.exec(step)?.[0],
    ], ["This entry is far into a long exchange.", "Read the exchange from the start", "Open the exchange", "Open the exchange"]);
    assert.ok(step.includes("This is a behind-the-scenes step in this exchange. It has no text."));
    const first = await render("conversations", "conv-big", { start: "1" });
    assert.match(first, /Later messages/);
  } finally {
    manifestStreams = manifest.streams;
  }
});

test("the link to read from the start is a plain first page, and its next page carries on from it with no gap", async () => {
  const far = await render("conversations", "conv-tie", { around: "conv-tie:b-399" });
  const start = readingLink(far, "Read the conversation from the start");
  assert.deepEqual(start, { start: "1" });
  const first = await render("conversations", "conv-tie", start);
  assert.equal(texts(first)[0], "conv-tie:a-000");
  assert.ok(!first.includes("far into"));
  const params = laterParams(first);
  assert.equal(params.around, undefined);
  const second = await render("conversations", "conv-tie", params);
  assert.equal(texts(first).at(-1), "conv-tie:b-019");
  assert.equal(texts(second)[0], "conv-tie:b-020", "the second page starts at the message after the first page's last");
  assert.equal(texts(second).length, 40);
});

test("a message inside the scan is marked, with no notice, and its next link carries the time bound it was issued under", async () => {
  const html = await render("conversations", "conv-tie", { around: "conv-tie:b-010" });
  assert.ok(html.includes("text-conv-tie:b-010<"));
  assert.equal((html.match(/data-focus/g) ?? []).length, 1);
  assert.ok(!html.includes("is further in"));
  assert.equal(laterParams(html).from, tieTime);
  assert.equal(laterParams(html).around, undefined);
});

test("opening a behind-the-scenes step shows the conversation title and plain explanation, not a redirect", async () => {
  const html = await render("messages", "conv-big:attach-1");
  assert.ok(html.includes("Whey isolate deals"));
  assert.ok(html.includes("This is a behind-the-scenes step in this conversation. It has no text."));
  assert.ok(!html.includes("Children ids"));
  assert.match(html, /<a [^>]*href="\/data-sources\/cin_1\/conversations\/conv-big"[^>]*>[\s\S]*?Open the conversation/);
  assert.match(html, /href="\/data-sources\/cin_1\/messages\/conv-big%3Aattach-1\?technical=1">Technical details<\/a>/);
});

test("a message with no time stays on its own page", async () => {
  const html = await render("messages", "conv-big:notime-1");
  assert.ok(html.includes("no time"));
  assert.ok(html.includes("Open the conversation"));
});

test("a conversation opened at a message it cannot draw shows its first page, marks nothing and does not say far into", async () => {
  const html = await render("conversations", "conv-big", { around: "conv-big:attach-1" });
  assert.ok(html.includes("message-number-0<"));
  assert.equal((html.match(/data-focus/g) ?? []).length, 0);
  assert.ok(!html.includes("far into"));
});

test("a message the ordered read does not return is not called far into; the person is sent to its own page", async () => {
  await assert.rejects(render("conversations", "conv-tie", { around: "conv-tie:z-ghost" }), (error: { digest?: string }) => {
    assert.match(String(error.digest), /NEXT_REDIRECT/);
    assert.ok(String(error.digest).includes("/data-sources/cin_1/messages/conv-tie%3Az-ghost?own=1"));
    return true;
  });
  // That page keeps the message on its own page instead of sending it back.
  const html = await render("messages", "conv-tie:z-ghost", { own: "1" });
  assert.ok(html.includes("ghost-text"));
  assert.ok(html.includes("Open the conversation"));
});

test("a true/false field on a record page reads Yes or No under a label without Is, on a page that is not a conversation too", async () => {
  const html = await render("messages", "conv-big:alt-1");
  assert.ok(!html.includes(">false<"));
  assert.match(html, /On current branch<[\s\S]*?>No</);
});

test("a conversation whose messages have nothing to read draws no reading view, so the page stays the plain record page", async () => {
  const html = await render("conversations", "conv-blank");
  assert.ok(html.includes("Attachments only"));
  assert.ok(!html.includes("rr-g-reading"));
  // The page is the plain record page, with whatever list of its messages that page already offers.
  assert.ok(html.includes("Technical details"));
});

test("blank messages with readable children show stored files or No text, including in a focused window", async (t) => {
  const original = manifestStreams;
  t.after(() => {
    manifestStreams = original;
    filePolicy = "all";
    holdFileRead = null;
  });
  const child = {
    name: "files",
    relationships: [{ stream: "messages", foreign_key: "message_key", cardinality: "has_one" }],
    schema: { properties: { message_key: { type: "string" }, label: { x_pdpp_role: "primary-title" } } },
  };
  manifestStreams = [...original, child];

  const ids = ["conv-blank:node-0", "conv-blank:node-1", "conv-blank:node-2"];
  fileReads.length = 0;
  const html = await render("conversations", "conv-blank");
  assert.match(html, /sunset\.jpg/);
  assert.match(html, />3 files</);
  assert.match(html, />No text</);
  assert.match(html, />You · <time/);
  assert.doesNotMatch(html, /pending\.jpg|private-blob/);
  assert.deepEqual([...fileReads].sort(), ids);

  // The parent can also declare the relationship without a reverse link.
  manifestStreams = [...original.map(stream => stream.name === "messages" ? {
    ...stream,
    relationships: [...(stream.relationships as unknown[]), {
      name: "files", stream: "files", foreign_key: "message_key", cardinality: "has_many",
    }],
  } : stream), { name: child.name, schema: child.schema }];
  const focused = await render("conversations", "conv-blank", { around: ids[0]! });
  assert.match(focused, /id="record-conv-blank:node-0"[^>]+data-focus/);
  assert.match(focused, /sunset\.jpg/);

  for (const policy of ["no-name", "no-blob", "no-link", "denied"] as const) {
    filePolicy = policy;
    fileReads.length = 0;
    const withheld = await render("conversations", "conv-blank");
    assert.doesNotMatch(withheld, /sunset\.jpg|pending\.jpg|private-blob/);
    assert.match(withheld, />No text</);
    if (policy === "no-name") {
      assert.match(withheld, />1 file</);
      assert.match(withheld, />3 files</);
    } else {
      assert.doesNotMatch(withheld, />[13] files?</);
      assert.deepEqual(fileReads, []);
    }
  }

  filePolicy = "no-blob";
  const newest = await render("conversations", newestBlank.id);
  assert.equal((newest.match(/>No text</g) ?? []).length, READING_PAGE_SIZE);
  assert.match(newest, /id="record-conv-newest-blank-42"/);
  assert.match(newest, /id="record-conv-newest-blank-81"/);
  assert.doesNotMatch(newest, /id="record-conv-newest-blank-41"/);
  const earlier = await render("conversations", newestBlank.id, readingLink(newest, "Earlier messages"));
  assert.deepEqual(orderedIds(earlier, newestBlank.id), expectedIds(newestBlank.id, 2, 42));
  const first = await render("conversations", newestBlank.id, { start: "1" });
  const later = await render("conversations", newestBlank.id, laterParams(first));
  assert.deepEqual(orderedIds(later, newestBlank.id), expectedIds(newestBlank.id, 40, 42));
  assert.equal((later.match(/>No text</g) ?? []).length, READING_PAGE_SIZE - 2);
  const last = await render("conversations", newestBlank.id, laterParams(later));
  assert.match(last, /id="record-conv-newest-blank-80"/);
  assert.match(last, /id="record-conv-newest-blank-81"/);
  assert.doesNotMatch(last, /id="record-conv-newest-blank-79"/);

  filePolicy = "all";
  const started = Promise.withResolvers<AbortSignal | undefined>();
  holdFileRead = started.resolve;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const slow = render("conversations", "conv-blank");
  const signal = await Promise.race([started.promise, slow.then(() => assert.fail("the file read never started"))]);
  t.mock.timers.tick(1_000);
  const fallback = await slow;
  assert.equal(signal?.aborted, true);
  assert.match(fallback, />No text</);
  assert.doesNotMatch(fallback, /sunset\.jpg|pending\.jpg|private-blob/);
});

test("a page reached by a redirect from a child is not sent on again", async () => {
  // A message page carrying `around` came from a parent redirect: it renders, it does not redirect back or on.
  const html = await render("messages", "conv-big:node-4322", { around: "conv-big:node-4322" });
  assert.ok(html.includes("message-number-4321") || html.includes("Open the conversation"));
});

test("the next page of a window still reads when the message it was opened at is gone, because the bound travels in the link", async () => {
  const first = await render("conversations", "conv-tie", { around: "conv-tie:b-010" });
  const shown = texts(first);
  const params = laterParams(first);
  const at = messages.findIndex((m) => m.id === "conv-tie:b-010");
  const [anchor] = messages.splice(at, 1);
  try {
    const second = await render("conversations", "conv-tie", params);
    assert.ok(texts(second).length > 0, "the next page is still drawn");
    const order = messages.filter((m) => m.data.conversation_id === "conv-tie" && typeof m.data.create_time === "string").sort((a, b) => String(a.data.create_time).localeCompare(String(b.data.create_time)) || a.id.localeCompare(b.id)).map((m) => m.id);
    assert.equal(`conv-tie:${texts(second)[0]?.split(":")[1]}`, order[order.indexOf(shown.at(-1) ? `conv-tie:${shown.at(-1)?.split(":")[1]}` : "") + 1]);
  } finally {
    messages.splice(at, 0, anchor as never);
  }
});

test("a cursor with a bound that is not a date is dropped, and the conversation restarts at its start", async () => {
  const html = await render("conversations", "conv-big", { cursor: "bogus-cursor", from: "not-a-date" });
  assert.ok(html.includes("message-number-0<"), "the first page is drawn, not nothing");
  assert.ok(!html.includes("Earlier messages"));
});

test("an old link with a cursor and the opened message but no bound restarts at that message", async () => {
  const html = await render("conversations", "conv-big", { around: "conv-big:node-4322", cursor: "bogus-cursor" });
  assert.ok(html.includes("message-number-4321"));
  assert.equal((html.match(/data-focus/g) ?? []).length, 1);
});

test("a Gmail message opens inside its thread even without a subject when the message can have readable children", async () => {
  manifestStreams = gmailStreams;
  try {
    await assert.rejects(render("messages", "gm-1"), (error: { digest?: string }) => {
      assert.match(String(error.digest), /NEXT_REDIRECT/);
      assert.ok(String(error.digest).includes("/data-sources/cin_1/threads/gt-1?around=gm-1"));
      return true;
    });
    await assert.rejects(render("messages", "gm-2"), (error: { digest?: string }) => {
      assert.match(String(error.digest), /NEXT_REDIRECT/);
      assert.ok(String(error.digest).includes("/data-sources/cin_1/threads/gt-1?around=gm-2"));
      return true;
    });
  } finally {
    manifestStreams = manifest.streams;
  }
});

test("the conversation skips page code, keeps tag-shaped prose, and shows a standalone address by its host", async () => {
  const code = messages[1]!;
  const link = messages[2]!;
  const prose = messages[5]!;
  const originalCode = code.data.content;
  const originalLink = link.data.content;
  const originalProse = prose.data.content;
  try {
    code.data.content = "// Page loader\nwindow.pageData={ready:true};";
    link.data.content = "https://workshops.example.test/guide#message";
    prose.data.content = "<Alice> hi there";
    const html = await render("conversations", conversation.id, { start: "1" });
    assert.doesNotMatch(html, /Page loader|window\.pageData/);
    assert.match(html, /&lt;Alice&gt; hi there/);
    assert.match(html, /<a href="https:\/\/workshops\.example\.test\/guide#message">workshops\.example\.test<\/a>/);
  } finally {
    code.data.content = originalCode;
    link.data.content = originalLink;
    prose.data.content = originalProse;
  }
});

test("an untitled session reads its messages through a child-declared link", async () => {
  manifestStreams = chatgptStreams().map((stream) => stream.name === "conversations"
    ? { ...stream, relationships: [{ name: "earlier", stream: "conversations", cardinality: "has_one", foreign_key: "id" }] }
    : stream);
  try {
    const html = await render("conversations", untitled.id);
    assert.match(html, /Text in an untitled session/);
    assert.doesNotMatch(html, /This record has no text/);

    await assert.rejects(render("messages", "untitled-first"), (error: { digest?: string }) => {
      assert.match(String(error.digest), /conversations\/conv-untitled\?around=untitled-first/);
      return true;
    });
    const focused = await render("conversations", untitled.id, { around: "untitled-first" });
    assert.match(focused, /Text in an untitled session/);
    assert.match(focused, /data-focus/);
    const empty = await render("conversations", untitledEmpty.id);
    assert.doesNotMatch(empty, /Text in an untitled session|rr-g-reading/);
  } finally {
    manifestStreams = manifest.streams;
  }
});

test("a chat reads each visible sender once and leaves unknown or unreadable senders blank", async (t) => {
  const initialLength = messages.length;
  t.after(() => {
    messages.splice(initialLength);
    manifestStreams = manifest.streams;
    peoplePolicy = "allow";
    peopleReadFails = false;
    holdPeopleRead = null;
  });
  const first = messages.find(row => row.id === "untitled-first")!;
  const oldRole = first.data.role;
  first.data.role = "xy";
  t.after(() => { first.data.role = oldRole; });
  for (const [index, role] of ["xy", "zz", "nt", "user"].entries()) {
    const id = `sender-test-${index}`;
    messages.push({ ...first, id, data: { ...first.data, id, role, content: `A message ${index}`, create_time: at(index + 300) } });
  }
  const linkedStreams = (actorValues: boolean) => [
    ...chatgptStreams({ actorValues }).map(stream => stream.name === "messages" ? {
      ...stream,
      relationships: [{ name: "participant", cardinality: "has_one", foreign_key: "role", stream: "participants" }, ...(stream.relationships as unknown[])],
    } : stream),
    { name: "participants", schema: { properties: { name: { x_pdpp_role: "primary-title" } } } },
  ];
  manifestStreams = linkedStreams(true);
  peopleReads.length = 0;
  const html = await render("conversations", untitled.id);
  assert.equal((html.match(/Ada Sender/g) ?? []).length, 2);
  assert.deepEqual(peopleReads, [["xy", "zz", "nt"]]);
  assert.match(html, />You · /);
  assert.doesNotMatch(html, /Wrong Sender|>(?:Xy|Zz|Nt)(?: · |<)/);
  assert.match(html, /A message 1/);

  const { assembleExplorerData } = await import("@pdpp/operator-ui/explore/explore-data-assembler");
  const { exploreRecordSecond } = await import("../../../../explore/explore-presentation.ts");
  const { getStreamMetadata, queryRecords } = await import("../../../../lib/rs-client.ts");
  const timeline = [first, ...messages.slice(initialLength)].map(message => ({
    ...message, connector_id: "c", connector_instance_id: "cin_1", record_key: message.id, object: "timeline_record",
  }));
  const source = { connection_id: "cin_1", connector_id: "c", connector_instance_id: "cin_1", streams: ["messages"] };
  peopleReads.length = 0;
  const { feed } = await assembleExplorerData({}, {
    getStreamMetadata,
    queryRecords,
    listConnectorManifests: async () => [{ connector_id: "c", streams: manifestStreams }],
    listConnectorSummaries: async () => ({ data: [source], has_more: false, object: "list" }),
    listExploreTimeline: async () => ({ data: timeline, has_more: false, snapshot_at: at(TOTAL), object: "list" }),
  } as never, "https://rs.test");
  assert.deepEqual(peopleReads, [["xy", "zz", "nt"]]);
  const rows = feed.map(entry => exploreRecordSecond(entry));
  assert.equal(rows.filter(row => row?.includes("Ada Sender")).length, 2);
  assert.ok(rows.some(row => row?.includes("You")));
  assert.doesNotMatch(rows.join(" "), /\b(?:xy|zz|nt)\b|Wrong Sender/i);

  for (const policy of ["hidden", "denied", "failed"] as const) {
    peopleReads.length = 0;
    peoplePolicy = policy === "failed" ? "allow" : policy;
    peopleReadFails = policy === "failed";
    const fallback = await render("conversations", untitled.id);
    assert.doesNotMatch(fallback, /Ada Sender|>(?:Xy|Zz|Nt)(?: · |<)/, policy);
    assert.match(fallback, /A message 1/, policy);
    assert.equal(peopleReads.length, policy === "failed" ? 1 : 0);
  }

  manifestStreams = linkedStreams(false);
  peopleReadFails = false;
  const withoutClasses = await render("conversations", untitled.id);
  assert.match(withoutClasses, /Ada Sender/);
  assert.doesNotMatch(withoutClasses, />(?:Xy|Zz|Nt)(?: · |<)/);
  const started = Promise.withResolvers<AbortSignal | undefined>();
  holdPeopleRead = started.resolve;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const slow = render("conversations", untitled.id);
  const signal = await Promise.race([started.promise, slow.then(() => assert.fail("the sender read never started"))]);
  t.mock.timers.tick(1_000);
  const fallback = await slow;
  assert.equal(signal?.aborted, true);
  assert.doesNotMatch(fallback, /Ada Sender|>(?:Xy|Zz|Nt)(?: · |<)/);
  assert.match(fallback, /A message 1/);
});
