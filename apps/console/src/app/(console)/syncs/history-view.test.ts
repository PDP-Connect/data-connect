// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import test from "node:test";
import { DEMO_SYNCS_MODEL } from "./syncs-demo.ts";
import { recentSyncPhrase, recentSyncsFilterHref, SyncsView, type RecentSyncsPaging } from "./syncs-view.tsx";
import type { RecentSyncEntry } from "./syncs-model.ts";

// The shared primitives use the classic JSX transform in this Node render path.
(globalThis as typeof globalThis & { React?: typeof React }).React = React;

const BANNED_VISIBLE_WORDS = /\b(verdict|coverage|fleet|projection|grant|bearer|manifest|run|stream|connector|instance|reference server)\b/i;
const FINAL_ROW_BORDER_CLASS_RE = /last:border-b-0/;
const FILTER_CAP_NOTE_RE = /Only the first 1,000 data sources are listed here\./;
const paging: RecentSyncsPaging = {
  connectorOptions: [
    { label: "All data sources", value: "" },
    { label: "Amazon", value: "amazon" },
  ],
  hasMore: true,
  isPaged: false,
  nextCursor: "next",
  params: {},
  statusOptions: [
    { label: "Any result", value: "" },
    { label: "Failed", value: "failed" },
  ],
};

function visibleHistoryText(model: typeof DEMO_SYNCS_MODEL, pagingState: RecentSyncsPaging, includeDetails = false) {
  const html = renderToStaticMarkup(
    createElement(SyncsView, {
      model,
      recentSyncsPaging: pagingState,
      sourceSummaries: [],
    })
  );
  const document = new JSDOM(html).window.document;
  if (!includeDetails) {
    for (const details of document.querySelectorAll("details")) details.remove();
  }
  return { document, text: document.body.textContent ?? "" };
}

test("history rows use one plain phrase for the result", () => {
  // DIRECTION.md, Values: each row uses a short phrase and words for its time.
  assert.equal(
    recentSyncPhrase({ outcome: "ok", status: "succeeded" } as RecentSyncEntry, false),
    "Sync finished"
  );
  assert.equal(recentSyncPhrase({ outcome: "failed", status: "failed" } as RecentSyncEntry, false), "Sync failed");
  assert.equal(recentSyncPhrase({ outcome: "ok", status: "succeeded" } as RecentSyncEntry, true), "Needs you");
});

test("history empty, row, and filtered states show their values without banned words", () => {
  const empty = visibleHistoryText({ ...DEMO_SYNCS_MODEL, recentSyncs: [] }, paging);
  assert.match(empty.text, /Syncs appear here when a data source finishes/);
  assert.match(empty.text, /All data sources/);
  assert.match(empty.text, /Any result/);
  assert.doesNotMatch(empty.text, BANNED_VISIBLE_WORDS);

  const filtered = visibleHistoryText(
    { ...DEMO_SYNCS_MODEL, recentSyncs: [] },
    { ...paging, params: { status: "failed" } }
  );
  assert.match(filtered.text, /No syncs match these filters/);
  assert.match(filtered.text, /Failed/);
  assert.doesNotMatch(filtered.text, BANNED_VISIBLE_WORDS);

  const rows = visibleHistoryText(DEMO_SYNCS_MODEL, paging);
  assert.ok(DEMO_SYNCS_MODEL.recentSyncs.length > 0, "demo data must include at least one sync row");
  // history-repair brief P3: one line separates the final row from page Details.
  const finalRow = rows.document.querySelector('[data-testid="syncs-recent-list"] ul li:last-child');
  assert.ok(finalRow);
  assert.match(finalRow.className, FINAL_ROW_BORDER_CLASS_RE);
  assert.match(rows.text, /Show more/);
  assert.doesNotMatch(rows.document.querySelector("a > span:nth-child(2) > span:first-child")?.className ?? "", /\btruncate\b/);
  assert.doesNotMatch(rows.text, BANNED_VISIBLE_WORDS);

  const details = visibleHistoryText(DEMO_SYNCS_MODEL, paging, true);
  assert.match(details.text, /Sync failed/);
  assert.doesNotMatch(details.text, /sync failed/);
});

test("history filters show the applied values on compact keyboard popovers", async () => {
  const { document } = visibleHistoryText(DEMO_SYNCS_MODEL, {
    ...paging,
    params: { connector_id: "amazon", status: "failed" },
  });
  const list = document.querySelector('[data-testid="syncs-recent-list"]');
  assert.ok(list);
  const triggers = [...list.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="dialog"]')];
  assert.deepEqual(triggers.map((trigger) => trigger.textContent?.trim()), ["Amazon⌄", "Failed⌄"]);
  assert.equal(list.querySelectorAll("select").length, 0);
  const sourceTrigger = triggers[0];
  assert.ok(sourceTrigger);
  // GRAMMAR.md 5: a filter is a chip (32px, one height; its press area is the 44px hit area), and
  // grammar.css keeps a chip inside the screen (button.rr-g-chip: max-width 100%).
  assert.equal(sourceTrigger.className, "rr-g-chip");
  const view = await readFile(new URL("../components/filter-pill.tsx", import.meta.url), "utf8");
  assert.match(view, /IcPopoverPopup[\s\S]{0,120}className="max-h-\[min\(24rem,calc\(100vh-2rem\)\)\] w-\[min\(20rem,calc\(100vw-2rem\)\)\]/);
});

test("History shows the source-filter cap note when the server page walk is bounded", () => {
  const note = "Only the first 1,000 data sources are listed here.";
  const result = visibleHistoryText(DEMO_SYNCS_MODEL, { ...paging, sourceFilterNote: note });
  // history-repair brief P2: a bounded source-filter walk says when it hits its cap.
  assert.match(result.text, FILTER_CAP_NOTE_RE);
});

test("filter options are links that apply at once, so a portaled popup cannot drop the choice", async () => {
  // The popover popup is portaled to <body> and unmounted while closed, so a
  // radio inside it is never part of a surrounding <form>. Each option is a
  // link that keeps the other filter and every other parameter, and restarts
  // at the newest page.
  const params = { connector_id: "amazon", page_cursor: "p2", run_cursor: "r9", status: "failed" };
  assert.equal(
    recentSyncsFilterHref(params, "status", "succeeded"),
    "/sync-history?connector_id=amazon&page_cursor=p2&status=succeeded"
  );
  assert.equal(recentSyncsFilterHref(params, "status", ""), "/sync-history?connector_id=amazon&page_cursor=p2");
  assert.equal(
    recentSyncsFilterHref(params, "connector_id", "github"),
    "/sync-history?connector_id=github&page_cursor=p2&status=failed"
  );
  const view = await readFile(new URL("history-source-filter.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(view, /type="radio"/);
  assert.match(view, /recentSyncsFilterHref\(params, name as "connector_id" \| "status", option\.value\)/);
});

test("failed History reads use a plain retry sentence without a technical fold", async () => {
  const source = await readFile(new URL("../sync-history/page.tsx", import.meta.url), "utf8");
  assert.match(source, /Couldn’t load sync history\.[\s\S]*?<TryAgain/);
  assert.doesNotMatch(source, /<details/);
});

test("selected filter rows expose current state on their link", async () => {
  const {Row} = await import("../components/row.tsx");
  const html = renderToStaticMarkup(React.createElement(Row, {href:"/sync-history?connection_id=chosen",name:"Chosen", "aria-current":"true"}));
  assert.match(html, /<a[^>]*aria-current="true"/);
});

test("source options keep date and problems while clearing paging, with current state on the selected option", async () => {
  const {RecentSyncsFilterPopover}=await import("./history-source-filter.tsx");
  const tree=RecentSyncsFilterPopover({path:"/sync-history",currentValue:"chosen",label:"Data source",name:"connection_id",options:[{value:"",label:"All data sources"},{value:"chosen",label:"Chosen"},{value:"other",label:"Other"}],params:{connection_id:"chosen",date:"2026-11-29",only_problems:"true",before:"2026-11-20",cursor:"old"}});
  const options=tree.props.options as readonly {href:string;label:string;selected:boolean}[];
  assert.equal(options.length,3);
  for(const [index,expected] of ["","chosen","other"].entries()) {
    const option=options[index]!;
    const url=new URL(option.href,"https://console.example");
    assert.equal(url.searchParams.get("connection_id"),expected||null);
    assert.equal(url.searchParams.get("date"),"2026-11-29");
    assert.equal(url.searchParams.get("only_problems"),"true");
    assert.equal(url.searchParams.has("before"),false);
    assert.equal(url.searchParams.has("cursor"),false);
    assert.equal(option.selected,expected==="chosen");
  }
  // The shared pill draws the current state on the option's link.
  const {FilterPill}=await import("../components/filter-pill.tsx");
  const popup=React.Children.toArray(FilterPill(tree.props).props.children)[1] as React.ReactElement<{children:React.ReactNode}>;
  const dom=new JSDOM(renderToStaticMarkup(popup.props.children));
  try {
    const links=Array.from(dom.window.document.querySelectorAll("a"));
    assert.equal(links.length,3);
    assert.deepEqual(links.map(link=>link.getAttribute("aria-current")),[null,"true",null]);
  } finally {dom.window.close();}
});

test("source group counts say type of data and types of data", () => {
  const group = DEMO_SYNCS_MODEL.groups[0];
  assert.ok(group);
  const stream = group.streams[0];
  assert.ok(stream);
  for (const count of [1, 2]) {
    const model = {
      ...DEMO_SYNCS_MODEL,
      groups: [{ ...group, streams: Array.from({ length: count }, (_, index) => ({ ...stream, stream: `fixture_${index}` })) }],
    };
    const { document } = visibleHistoryText(model, paging, true);
    assert.equal(document.querySelector(".rr-sync-group__count")?.textContent?.trim(),
      `${count} ${count === 1 ? "type of data" : "types of data"}`);
  }
});
