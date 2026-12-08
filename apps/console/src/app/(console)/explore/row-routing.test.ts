// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const LIVE_CANVAS_FILE = new URL("./explore-canvas.tsx", import.meta.url);
const SHARED_RECORD_ROW_FILE = new URL("../components/record-row.tsx", import.meta.url);
const SHARED_FEED_ROW_RE = /return\s*<RecordRow\b(?=[^>]*\bentry=\{entry\})(?=[^>]*\bhideSource=\{singleSource\})[^>]*\/>/;
const CONCRETE_RECORD_ROW_HREF_RE = /href=\{dashboardRoutes\.record\(entry\.connectionId \?\? entry\.connectorId, entry\.stream, entry\.recordId\)\}/;
import { test } from "node:test";
import { dashboardRoutes, sandboxRoutes } from "@pdpp/operator-ui/components/views/routes";

// Explore brief decision 5: the whole row peeks on desktop and opens the record on a phone.
const MOBILE_ROW_LINK_RE = /className=\{`\$\{rowClassName\} rr-x-row--mobile`\}[\s\S]{0,80}href=\{detailHref\}/;
const DESKTOP_ROW_PEEK_BUTTON_RE = /className=\{`\$\{rowClassName\} rr-x-row--desktop`\}[\s\S]{0,240}onClick=\{onSelect\}/;
// The forbidden meta re-render of the secondary (= rowSecondary, which the shared
// RecordIdentity cell already shows). Its presence = the double-rendered secondary bug.
const META_SECONDARY_SNIPPET_RE = /rr-x-row__snippet-text">\{snippet\}/;

// The view renders <Link href={routes.record(entry.connectionId ?? entry.connectorId, …)}>.
// `resolveConnectionForRecordsRoute` accepts either a connection_id (preferred)
// or a connector_id (falls back to the FIRST matching connection). To avoid
// the route-level guess when we know the concrete connection, the row link
// MUST pass the connection_id segment.

test("row link uses the concrete connection_id when known", () => {
  const entry: { connectionId: string | null; connectorId: string } = {
    connectionId: "conn-work",
    connectorId: "gmail",
  };
  const href = dashboardRoutes.record(entry.connectionId ?? entry.connectorId, "messages", "rec-1");
  assert.equal(href, "/data-sources/conn-work/messages/rec-1");
});

test("row link falls back to connector_id when connection identity is genuinely unknown", () => {
  const entry: { connectionId: string | null; connectorId: string } = {
    connectionId: null,
    connectorId: "gmail",
  };
  const href = dashboardRoutes.record(entry.connectionId ?? entry.connectorId, "messages", "rec-1");
  assert.equal(href, "/data-sources/gmail/messages/rec-1");
});

test("row link routes two same-connector connections to distinct paths", () => {
  // Regression: prior code passed `entry.connectorId` directly, sending two
  // distinct Gmail connections through the same `/sources/gmail`
  // path, where `resolveConnectionForRecordsRoute` picks the first match.
  const personalEntry: { connectionId: string | null; connectorId: string } = {
    connectionId: "conn-personal",
    connectorId: "gmail",
  };
  const workEntry: { connectionId: string | null; connectorId: string } = {
    connectionId: "conn-work",
    connectorId: "gmail",
  };
  const personal = dashboardRoutes.record(personalEntry.connectionId ?? personalEntry.connectorId, "messages", "rec-1");
  const work = dashboardRoutes.record(workEntry.connectionId ?? workEntry.connectorId, "messages", "rec-1");
  assert.notEqual(personal, work);
  assert.equal(personal, "/data-sources/conn-personal/messages/rec-1");
  assert.equal(work, "/data-sources/conn-work/messages/rec-1");
});

test("route-map binding keeps live sources and legacy sandbox records distinct", () => {
  const subject = {
    connectionId: "conn-work/account",
    connectorId: "gmail",
    recordId: "rec/1#two",
    stream: "messages/threads",
  };

  assert.equal(
    dashboardRoutes.record(subject.connectionId, subject.stream, subject.recordId),
    "/data-sources/conn-work%2Faccount/messages%2Fthreads/rec%2F1%23two"
  );
  assert.equal(
    sandboxRoutes.record(subject.connectionId, subject.stream, subject.recordId),
    "/sandbox/records/conn-work%2Faccount/messages%2Fthreads/rec%2F1%23two"
  );
});

// Explore brief decision 5: desktop rows open the inspector; phone rows open the full record.
// message-order-2.md: phone and desktop use Today's RecordRow link.
test("LIVE FeedRow: mobile tap routes to the full record detail (R4)", async () => {
  const src = await readFile(LIVE_CANVAS_FILE, "utf8");
  assert.match(src, SHARED_FEED_ROW_RE);
  assert.match(await readFile(SHARED_RECORD_ROW_FILE, "utf8"), CONCRETE_RECORD_ROW_HREF_RE);
});

// message-order-2.md: phone and desktop use Today's RecordRow link.
test("LIVE FeedRow: desktop uses the same record link as the phone", async () => {
  const src = await readFile(LIVE_CANVAS_FILE, "utf8");
  assert.match(src, SHARED_FEED_ROW_RE);
  assert.match(await readFile(SHARED_RECORD_ROW_FILE, "utf8"), CONCRETE_RECORD_ROW_HREF_RE);
});

// Explore brief decision 5: each row has one title, one kind/source line, and one time.
// message-order-2.md: phone and desktop use Today's RecordRow link.
test("LIVE FeedRow: shows a single kind/source context line without a match excerpt", async () => {
  const src = await readFile(LIVE_CANVAS_FILE, "utf8");
  assert.match(src, SHARED_FEED_ROW_RE);
  const row = await readFile(SHARED_RECORD_ROW_FILE, "utf8");
  assert.match(row, /exploreRecordSecond\(entry, \{ account: hideSource \? undefined :/);
  assert.doesNotMatch(row, /rr-x-row__snippet-text|entry\.snippet/);
});

test("Explore's shared record row routes each same-service account and does not guess a headline", async () => {
  const React = await import("react");
  Object.assign(globalThis, { React });
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { JSDOM } = await import("jsdom");
  const { RecordRow } = await import("../components/record-row.tsx");
  for (const width of [390, 1280]) {
    const dom = new JSDOM("<body></body>");
    Object.defineProperty(dom.window, "innerWidth", { value: width });
    try {
      for (const connectionId of ["personal", "work"]) {
        const entry = {
          connectionId,
          connectorId: "gmail",
          connectionDisplayName: connectionId,
          sourceName: "Example source",
          stream: "messages",
          recordId: "rec/1",
          displayAt: "2026-11-24T10:00:00Z",
          displayIsSemantic: false,
          emittedAt: "2026-11-24T10:00:00Z",
          preview: {
            kind: "generic" as const,
            fields: [{ name: "subject", label: "Subject", value: "Guessed headline" }],
          },
        };
        for (const hideSource of [false, true]) {
          dom.window.document.body.innerHTML = renderToStaticMarkup(
            React.createElement(RecordRow, { language: "en-US", entry, hideSource, now: Date.parse("2026-11-24T12:00:00Z"), zone: 0 }),
          );
          const anchor = dom.window.document.querySelector("a");
          assert.equal(anchor?.getAttribute("href"), `/data-sources/${connectionId}/messages/rec%2F1`);
          assert.equal(anchor?.querySelector(".rr-g-record-name")?.textContent, "Guessed headline");
          assert.equal(anchor?.querySelector(".rr-g-row__mark") !== null, !hideSource);
          const context = anchor?.querySelectorAll(".rr-g-record-second");
          assert.equal(context?.length, 1, "render exactly one kind/source context line");
          assert.equal(context?.[0]?.textContent?.includes("Example source"), !hideSource);
        }
      }
    } finally {
      dom.window.close();
    }
  }
});
