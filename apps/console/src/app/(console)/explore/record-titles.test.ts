// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { humanizeFieldLabel, streamSingularLabel } from "@pdpp/display";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { presentTimelineRecords } from "@pdpp/operator-ui/explore/explore-data-assembler";
import { homeRecordRows } from "../components/views/new-records.tsx";
import { exploreRecordRow, exploreRecordSecond, exploreRecordTitle } from "./explore-presentation.ts";

const DAY = "2026-12-04T10:00:00Z";
const gmail = JSON.parse(readFileSync(new URL("../../../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/gmail/manifest.json", import.meta.url), "utf8"));
const shippedManifest = (connector: string) => JSON.parse(readFileSync(new URL(`../../../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/${connector}/manifest.json`, import.meta.url), "utf8"));
const thread = (data: Record<string, unknown>) => ({
  connector_id: "gmail", connector_instance_id: "mail", stream: "threads", record_key: "t1", object: "timeline_record" as const,
  emitted_at: DAY, semantic_time: DAY, data: { id: "t1", message_count: 1, last_message_date: DAY, first_message_date: DAY, ...data },
});
const present = (data: Record<string, unknown>) => presentTimelineRecords([thread(data)], [], { listConnectorManifests: async () => [gmail] } as never).then(([entry]) => entry!);

test("Explore titles use the shipped kind label or an authored singular while named rows keep their kind line", async () => {
  const notion = shippedManifest("notion");
  const id = "3afbab2e-cb77-4d3e-b147-b3ac576d3f94";
  const database = (title: string | null) => ({
    connector_id: notion.connector_key, connector_instance_id: "work", stream: "databases", record_key: id,
    object: "timeline_record" as const, emitted_at: DAY, semantic_time: DAY,
    data: { id, title, created_time: DAY, last_edited_time: DAY, archived: false },
  });
  const heldManifest = { ...notion, streams: notion.streams.map((stream: { name: string; display?: object }) =>
    stream.name === "databases" ? { ...stream, display: { ...stream.display, singular_label: "Shared collection" } } : stream) };
  for (const [manifest, fallback] of [[notion, "Your Notion database"], [heldManifest, "Shared collection"]] as const) {
    const project = async (title: string | null) => {
      const [entry] = await presentTimelineRecords([database(title)], [], { listConnectorManifests: async () => [manifest] } as never);
      assert.ok(entry);
      return entry;
    };
    const now = Date.UTC(2026, 11, 7);
    assert.equal(exploreRecordRow(await project(null), now, 0, "en-US").title, `${fallback} from Dec\u00a04`);
    const named = await project("Quarterly planning");
    assert.equal(exploreRecordRow(named, now, 0, "en-US").title, "Quarterly planning");
    assert.equal(exploreRecordSecond(named), "Databases");
  }
});

test("the shared record label preserves spelling and case outside the final suffix", () => {
  for (const [connector, name, expected] of [
    ["oura_browser", "readiness", "Your readiness"],
    ["garmin_browser", "hrv", "Your Garmin HRV status"],
    ["chatgpt", "memories", "ChatGPT memory"],
    ["notion", "databases", "Your Notion database"],
  ] as const) {
    const stream = shippedManifest(connector).streams.find((stream: { name: string }) => stream.name === name);
    assert.ok(stream);
    assert.equal(streamSingularLabel(name, stream), expected);
  }
  // The shipped H-E-B schema uses this spelling. Exercise the suffix without inventing an addresses stream.
  const profile = shippedManifest("heb").streams.find((stream: { name: string }) => stream.name === "profile");
  const addresses = Object.keys(profile.schema.properties).find((name) => name === "delivery_addresses");
  assert.ok(addresses);
  assert.equal(streamSingularLabel(addresses), "Delivery address");
});

test("an authored stream singular wins over the shipped legacy singular", () => {
  const strava = shippedManifest("strava_browser");
  const summary = strava.mobile.pageshim.summary;
  const stream = strava.streams.find((stream: { name: string }) => stream.name === summary.stream);
  assert.ok(stream);
  assert.equal(streamSingularLabel(stream.name, stream, summary), "Activity");
  assert.equal(streamSingularLabel(stream.name, { display: { ...stream.display, singular_label: "Workout" } }, summary), "Workout");
});

test("a declared title wins over every other text the record carries", async () => {
  const entry = await present({ subject: "Lease renewal", name: "Someone", description: "Longer words" });
  assert.equal(exploreRecordTitle({ ...entry, language: "en-US", now: Date.UTC(2026, 11, 7) }), "Lease renewal");
});

test("without a declared title the first human text names the record: title, subject, name, description, then the body", () => {
  const field = (name: string, value: string) => ({ label: humanizeFieldLabel(name), name, value });
  const title = (preview: ExplorerFeedEntry["preview"]) => exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), displayAt: DAY, preview, stream: "threads" });
  const all = [field("description", "Third"), field("name", "Second"), field("subject", "First"), field("id", "unrelated")];
  assert.equal(title({ kind: "generic", fields: all }), "First");
  assert.equal(title({ kind: "generic", fields: all.filter(item => item.name !== "subject") }), "Second");
  assert.equal(title({ kind: "generic", fields: all.slice(0, 1) }), "Third");
  assert.equal(title({ kind: "message", body: "  Hello Alex  \nNext line" }), "Hello Alex");
  // Trimmed, and a long text stops at a readable length.
  assert.equal(title({ kind: "generic", fields: [field("subject", "   padded   ")] }), "padded");
  assert.ok(title({ kind: "generic", fields: [field("subject", "word ".repeat(80))] }).length <= 120);
  // Text that is not words does not name a record: placeholders, ids, numbers, lists, one long unbroken token.
  for (const value of ["(no subject)", "g-user_id", "145", '["a","b"]', "a1b2c3d4e5f6".repeat(5)]) {
    assert.equal(title({ kind: "generic", fields: [field("subject", value), field("name", "Fallback name")] }), "Fallback name");
  }
});

test("only the first line of a declared body can name a record; a blank or unreadable first line falls to the date", () => {
  const title = (body: string) => exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), displayAt: DAY, preview: { kind: "message", body }, stream: "threads" });
  assert.equal(title("\nConfidential follow-up"), "Thread from Dec\u00a04");
  assert.equal(title("   \r\nConfidential follow-up"), "Thread from Dec\u00a04");
  assert.equal(title("https://example.test/a?t=1\nQuarterly numbers"), "Thread from Dec\u00a04");
  assert.equal(title("Quarterly numbers\nConfidential follow-up"), "Quarterly numbers");
});

const NOT_NAMES = [
  "ada@example.com", "first.last+tag@mail.example.org",
  "https://example.test/path?token=abc", "www.example.test/a", "ftp://files.example.test/x",
  "9f86d081884c7d659a2feaa0", "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  "dGhpcyBpcyBhbiBpZA", "AbCd1234EfGh5678IjKl", "a1b2c3d4", "id_8f3k2m", "tracking-token-ab12",
  "const total = items.length", "function render() { return 1 }", "if (a => b) { go(); }", "<div class=\"x\">hi</div>", "SELECT * FROM t;", "foo()",
  "aGVsbG8gd29ybGQ",
];
const NAMES = ["Lease renewal", "Re: dinner on Friday?", "Update on your order", "Return policy", "Q3 plan; budget", "Meeting (rescheduled)", "Hello", "Portal 2", "Zoë", "Sam Plays", "Invoice #4821 is ready", "McDonald", "iPhone", "DataConnect", "Internationalization", "Pneumonoultramicroscopic", "state-of-the-art-design"];

test("addresses, links, opaque ids and code are not promoted to names; short ordinary subjects are", () => {
  const field = (name: string, value: string) => ({ label: humanizeFieldLabel(name), name, value });
  const title = (value: string) => exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), displayAt: DAY, preview: { kind: "generic", fields: [field("subject", value)] }, stream: "threads" });
  for (const value of NOT_NAMES) assert.equal(title(value), "Thread from Dec\u00a04", value);
  for (const value of NAMES) assert.equal(title(value), value, value);
  // The same screen applies to the first line of a body.
  for (const value of NOT_NAMES) {
    assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), displayAt: DAY, preview: { kind: "message", body: value }, stream: "threads" }), "Thread from Dec\u00a04", value);
  }
  // A declared title is the author's word: it is screened for addresses, links, hashes and long ids only, and markup in it is shown as text.
  const declared = (value: string) => exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), displayAt: DAY, preview: { kind: "titled", title: value }, stream: "threads" });
  const CODE = ["const total = items.length", "function render() { return 1 }", "if (a => b) { go(); }", "<div class=\"x\">hi</div>", "SELECT * FROM t;", "foo()"];
  const AUTHOR_WORDS = ["id_8f3k2m", "aGVsbG8gd29ybGQ", ...CODE];
  for (const value of NOT_NAMES.filter(value => !AUTHOR_WORDS.includes(value))) assert.equal(declared(value), "Thread from Dec\u00a04", value);
  for (const value of AUTHOR_WORDS) assert.equal(declared(value), value);
  for (const value of NAMES) assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), displayAt: DAY, preview: { kind: "titled", title: value }, stream: "threads" }), value, value);
});

test("a record is never titled by its kind: a thread whose subject is empty is named from its date", async () => {
  const entry = await present({ subject: "" });
  assert.equal(exploreRecordTitle({ ...entry, language: "en-US", now: Date.UTC(2026, 11, 7) }), "Your conversation from Dec\u00a04");
  assert.equal(exploreRecordRow(entry, Date.UTC(2026, 11, 7), 0, "en-US").title, "Your conversation from Dec\u00a04");
  const kinds = new Set(["threads", "messages", "owned_games", "user", "balances", "message_bodies"].flatMap(stream => [
    humanizeFieldLabel(stream), humanizeFieldLabel(stream).toLowerCase(),
  ]));
  for (const stream of ["threads", "messages", "owned_games", "user", "balances", "message_bodies"]) {
    for (const preview of [undefined, { kind: "generic" as const }, { kind: "event" as const, title: "(no subject)" }, { kind: "generic" as const, title: "  " }]) {
      const title = exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), connectionDisplayName: "Source", displayAt: DAY, preview, stream });
      assert.ok(!kinds.has(title), `${stream}: ${title}`);
    }
  }
});

test("the last resort says the date, else the source, else that the record is untitled", () => {
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), connectionDisplayName: "Gmail", displayAt: DAY, stream: "threads" }), "Thread from Dec\u00a04");
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), connectionDisplayName: "Gmail", stream: "threads" }), "Thread from Gmail");
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), connectionDisplayName: "Gmail", displayAt: "not a date", stream: "threads" }), "Thread from Gmail");
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), stream: "threads" }), "Untitled record");
  // An authored singular name is used as written; a stream name is made singular.
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), displayAt: DAY, recordLabel: "Email", stream: "messages" }), "Email from Dec\u00a04");
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), displayAt: DAY, stream: "message_bodies" }), "Message body from Dec\u00a04");
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), displayAt: DAY, stream: "activities" }), "Activity from Dec\u00a04");
});

test("a title built from the kind leaves the second line to the source; a title from the record's text keeps the kind there", () => {
  const dated = { connectionDisplayName: "Gmail", displayAt: DAY, stream: "threads" };
  assert.equal(exploreRecordSecond(dated, { account: "Gmail" }), "Gmail");
  const named = { connectionDisplayName: "Gmail", preview: { kind: "generic" as const, title: "Lease renewal" }, stream: "threads" };
  assert.equal(exploreRecordSecond(named, { account: "Gmail" }), "Threads · Gmail");
});

const entry = (connection: string, index: number, day = "2026-12-04"): ExplorerFeedEntry => ({
  connectorId: connection, connectionId: connection, connectionDisplayName: connection, stream: "threads", recordId: `${connection}-${index}`,
  displayAt: `${day}T${String(12 - index).padStart(2, "0")}:00:00Z`, emittedAt: `${day}T12:00:00Z`, displayIsSemantic: true, feedRole: "row",
  preview: { kind: "generic", title: `${connection} ${index}` },
});

test("Home shows at most two records per source per day, whichever source is busy", () => {
  const mail = Array.from({ length: 5 }, (_, index) => entry("mail", index));
  const chat = Array.from({ length: 3 }, (_, index) => entry("chat", index + 5));
  const rows = homeRecordRows([...mail, ...chat], 0);
  const shown = (source: string) => rows.filter(row => row.entry.connectionId === source).map(row => row.entry.recordId);
  assert.deepEqual(shown("mail"), ["mail-0", "mail-1"]);
  assert.deepEqual(shown("chat"), ["chat-5", "chat-6"]);
  // The next day is its own allowance for the same source.
  const next = homeRecordRows([...mail, entry("mail", 0, "2026-12-03"), entry("mail", 1, "2026-12-03"), entry("mail", 2, "2026-12-03")], 0);
  assert.equal(next.filter(row => row.entry.connectionId === "mail").length, 4);
});

test("when the per-stream metadata read fails, Explore still never titles a record by its kind", async () => {
  const { assembleExplorerData } = await import("@pdpp/operator-ui/explore/explore-data-assembler");
  const records = [
    thread({ subject: "Lease renewal" }),
    { ...thread({ subject: "" }), record_key: "t2" },
    { ...thread({ subject: "9f86d081884c7d659a2feaa0" }), record_key: "t3" },
  ];
  const source = new Proxy({
    kind: "sandbox",
    supportsExploreTimelineDirection: async () => false,
    listConnectorManifests: async () => [gmail],
    listConnectorSummaries: async () => ({ object: "list", data: [{ connection_id: "mail", connector_id: "gmail", connector_instance_id: "mail", streams: ["threads"], membership_state: "complete" }], has_more: false }),
    readConnectorManifests: async () => ({ manifests: [gmail], unreadableConnectorIds: [] }),
    // The read that carries the declared roles fails: this is the role-less fallback.
    getStreamMetadata: async () => { throw new Error("metadata unavailable"); },
    queryRecords: async () => ({ object: "list", data: records.map(item => ({ id: item.record_key, data: item.data, emitted_at: item.emitted_at })), has_more: false }),
    isHybridRetrievalAdvertised: async () => false,
    isSemanticRetrievalAdvertised: async () => false,
  }, { get(target, key) { if (key === "then") return undefined; return target[key as keyof typeof target] ?? (async () => { throw new Error(`unused read: ${String(key)}`); }); } }) as never;
  const view = await assembleExplorerData({ since: "2026-12-01", until: "2026-12-06" }, source, "https://data.example");
  const titles = view.feed.map(entry => exploreRecordTitle({ ...entry, language: "en-US", now: Date.UTC(2026, 11, 7) })).sort();
  assert.equal(titles.length, 3);
  assert.deepEqual(titles, ["Lease renewal", "Your conversation from Dec\u00a04", "Your conversation from Dec\u00a04"]);
  // The fallback really ran: the metadata read failed and said so.
  assert.ok(view.warnings.some(warning => warning.code === "search_meta_warning"));
});

test("incidental text that contains an address or link anywhere is not a name", () => {
  const INCIDENTAL = ["Contact fixture@example.invalid", "Link https://example.invalid/path", "Write to ada@example.com about it", "See www.example.invalid/page today", "ftp://files.example.invalid/x is down"];
  const field = (value: string) => ({ label: "Subject", name: "subject", value });
  for (const value of INCIDENTAL) {
    assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), displayAt: DAY, preview: { kind: "generic", fields: [field(value)] }, stream: "threads" }), "Thread from Dec\u00a04", value);
    assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), displayAt: DAY, preview: { kind: "message", body: `${value}\nSecond line` }, stream: "threads" }), "Thread from Dec\u00a04", value);
    // The next candidate is used whole; nothing is stripped out of the rejected one.
    assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), displayAt: DAY, preview: { kind: "generic", fields: [field(value), { label: "Name", name: "name", value: "Quarterly numbers" }] }, stream: "threads" }), "Quarterly numbers", value);
  }
  // A declared title is the author's word, so only a whole address or link is refused there.
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), displayAt: DAY, preview: { kind: "titled", title: "Contact fixture@example.invalid" }, stream: "threads" }), "Contact fixture@example.invalid");
  // Control: an ordinary multi-word subject stays a title.
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), displayAt: DAY, preview: { kind: "generic", fields: [field("Contact the landlord about the lease")] }, stream: "threads" }), "Contact the landlord about the lease");
});

test("a word is not refused for its capitals or length; ids are refused for their digits, hex or base64 shape", () => {
  const title = (value: string) => exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), displayAt: DAY, preview: { kind: "generic", fields: [{ label: "Name", name: "name", value }] }, stream: "threads" });
  for (const word of ["McDonald", "iPhone", "DataConnect", "YouTube", "Internationalization", "Pneumonoultramicroscopic"]) assert.equal(title(word), word);
  for (const id of ["a1b2c3d4", "deadbeef1234", "0123456789abcdef", "dGhpcyBpcyBhbiBpZA", "aGVsbG8gd29ybGQ", "Zm9vYmFyYmF6", "id_8f3k2m", "x9"]) assert.equal(title(id), "Thread from Dec\u00a04", id);
});

test("an address or link is refused wherever it sits in the text, and the next safe candidate wins whole", () => {
  const WRAPPED = [
    "See (https://example.invalid/example)", "Link <https://example.invalid/a>", 'Read "https://example.invalid/a" now', "Visit [www.example.invalid/page]",
    "Docs:https://example.invalid/a", "Source=https://example.invalid/a", "Mail (ada@example.com)", "Mail <ada@example.com>", 'Reply "ada@example.com" soon', "Cc:ada@example.com",
  ];
  const field = (name: string, value: string) => ({ label: humanizeFieldLabel(name), name, value });
  for (const value of WRAPPED) {
    const next = exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), displayAt: DAY, preview: { kind: "generic", fields: [field("subject", value), field("name", "Quarterly numbers")] }, stream: "threads" });
    assert.equal(next, "Quarterly numbers", value);
    assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), displayAt: DAY, preview: { kind: "generic", fields: [field("subject", value)] }, stream: "threads" }), "Thread from Dec\u00a04", value);
    assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), displayAt: DAY, preview: { kind: "message", body: value }, stream: "threads" }), "Thread from Dec\u00a04", value);
  }
  // A lone token with digits stays refused; the date and source is the fallback.
  for (const value of ["Q3", "iPhone15"]) {
    assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), displayAt: DAY, preview: { kind: "generic", fields: [field("subject", value)] }, stream: "threads" }), "Thread from Dec\u00a04", value);
  }
});
