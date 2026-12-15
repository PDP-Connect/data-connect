// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// The two approval pages — the one the server draws and the one the console draws — for the same request.
// They must say the same words, in the same order, over the same choices.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { approvalCopies, approvalLabels, approvalNothingCopied, approvalSourceCount, approvalSourceSearchFrom, approvalSourceWords, approvalTypeCount } from "@pdpp/display";
import { canonicalConnectorKey } from "../../../../../reference-implementation/server/connector-key.ts";
import { encodeHostedMcpSelection, encodeHostedMcpStreamSelection, hostedMcpSourceKey } from "../../../../../reference-implementation/server/hosted-mcp-selection.ts";
import { escapeHtml, renderActionRow, renderKeyValueList, renderResultState } from "../../../../../reference-implementation/server/hosted-ui.ts";
import { buildHostedMcpConsentChallengeModel, renderHostedMcpSourceSelection } from "../../../../../reference-implementation/server/routes/as-consent-ui-helpers.ts";
import { ConsentScreen } from "./consent-screen-client.tsx";

Object.assign(globalThis, { React });

const STEAM = "https://registry.pdpp.dev/connectors/steam";
const STREAMS = ["profile", "owned_games", "recent_games", "wishlist", "friends"];
const QUERY = {
  client_id: "client_demo",
  code_challenge: "a".repeat(43),
  code_challenge_method: "S256",
  redirect_uri: "https://client.example/callback",
  response_type: "code",
  scope: "mcp",
  state: "s",
};
const CLIENT = { client_display: { name: "Scene Assistant" }, client_id: "client_demo", registration_mode: "pre_registered_public" };

// The server renderer takes a small set of drawing helpers; the page body is all this test reads.
const ui = {
  escapeHtml,
  renderActionRow,
  renderHostedDocument: ({ body }: { body: string }) => body,
  renderKeyValueList,
  renderPageIntro: ({ title }: { title: string }) => `<h1>${escapeHtml(title)}</h1>`,
  renderResultState,
  renderSurface: ({ children }: { children: string }) => children,
};

function capsFor(accounts: readonly string[], knownEmpty: (opts: { connectorInstanceId: string | null }) => Promise<string[]> = async () => []) {
  const bindings = accounts.map((name, index) => ({ _display: name, connectorInstanceId: `cin_steam_${index + 1}` }));
  return {
    canonicalConnectorKey,
    encodeHostedMcpSelection,
    encodeHostedMcpStreamSelection,
    getConnectorManifest: async () => ({
      display_name: "Steam",
      source_declaration: { source: { id: STEAM, kind: "connector" } },
      streams: STREAMS.map(name => ({ description: name, name })),
    }),
    hostedMcpSourceKey,
    isInternalConnectorId: () => false,
    listActiveBindingsForGrant: async () => bindings,
    listRegisteredConnectorIds: async () => [STEAM],
    listKnownEmptyStreams: knownEmpty,
    projectBindingForWire: (binding: { _display: string; connectorInstanceId: string }) => ({
      connection_id: binding.connectorInstanceId,
      display_name: binding._display,
    }),
  };
}

/** What a person reads: no markup, no scripts, one line per block. */
function readableLines(html: string): string[] {
  return html
    .replace(/<(script|style|svg)[\s\S]*?<\/\1>/g, " ")
    .replace(/<(br|\/p|\/div|\/h[1-6]|\/li|\/label|\/button|\/summary|\/section)[^>]*>/g, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .split("\n")
    .map(line => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/** The technical details repeat the request as data; the person's reading ends where they begin. */
function untilTechnicalDetails(lines: string[]): string[] {
  const at = lines.indexOf(approvalLabels.technical);
  return at < 0 ? lines : lines.slice(0, at);
}

/** An app whose identity document this server fetched from its own address: the one kind DataConnect vouches for. */
const VOUCHED = {
  client: { client_display: { name: "Scene Assistant" }, client_id: "https://app.example/id.json", registration_mode: "client_id_metadata_document" },
  query: { ...QUERY, client_id: "https://app.example/id.json", redirect_uri: "https://app.example/callback" },
};

async function bothPages(
  accounts: readonly string[],
  knownEmpty?: (opts: { connectorInstanceId: string | null }) => Promise<string[]>,
  who: { client: object; query: typeof QUERY } = { client: CLIENT, query: QUERY },
) {
  const caps = capsFor(accounts, knownEmpty);
  const hosted = await renderHostedMcpSourceSelection("owner_local", who.query as never, "csrf", "DataConnect", caps as never, ui as never, {
    client: who.client as never,
    registeredRedirectUris: [who.query.redirect_uri],
  });
  const model = await buildHostedMcpConsentChallengeModel("c", "owner_local", caps as never, ui as never, who.client as never, who.query.redirect_uri);
  const noop = async () => ({ ok: true as const, redirectUrl: "" });
  const console_ = renderToStaticMarkup(React.createElement(ConsentScreen as never, { acceptAction: noop, model, rejectAction: noop }));
  return {
    console: untilTechnicalDetails(readableLines(console_)),
    hosted: untilTechnicalDetails(readableLines(hosted)),
    markup: { console: console_, hosted },
  };
}

const accountsOf = (count: number) => Array.from({ length: count }, (_, index) => `Library ${index + 1}`);

/** The rows both pages offer, in the order they offer them. */
function rowsOf(lines: readonly string[]) {
  const text = lines.join("\n");
  return {
    accounts: text.match(/Library \d+/g) ?? [],
    counts: text.match(/\d+ of \d+ types? of data/g) ?? [],
    serviceHeads: text.match(/Steam\s+\d[\d,]* data sources?/g)?.map(head => head.replace(/\s+/g, " ")) ?? [],
  };
}

for (const count of [1, 2, 10, 34]) {
  test(`both approval pages offer ${count} data source${count === 1 ? "" : "s"} in the same words and order`, async () => {
    const pages = await bothPages(accountsOf(count));
    const hosted = rowsOf(pages.hosted);
    const console_ = rowsOf(pages.console);

    // Numbers sort as numbers: Library 2 comes before Library 10, on both pages.
    const expected = accountsOf(count);
    assert.deepEqual(hosted.accounts, expected, "the server's page orders accounts by number");
    assert.deepEqual(console_.accounts, expected, "the console's page orders accounts by number");

    // Each row says ticked of offered, from the one function.
    const ticks = Array.from({ length: count }, () => approvalTypeCount(0, STREAMS.length));
    assert.deepEqual(hosted.counts, ticks);
    assert.deepEqual(console_.counts, ticks);

    // A service with several accounts is named once, with its count.
    const heads = count > 1 ? [`Steam ${approvalSourceCount(count)}`] : [];
    assert.deepEqual(hosted.serviceHeads, heads);
    assert.deepEqual(console_.serviceHeads, heads);

    // The search box appears on both pages at the same length of list, with the same words.
    const searchable = count > approvalSourceSearchFrom(false);
    assert.equal(pages.markup.hosted.includes(`placeholder="${approvalSourceWords.find}"`), searchable, "server page search");
    assert.equal(pages.markup.console.includes(`placeholder="${approvalSourceWords.find}"`), searchable, "console page search");
  });
}

test("both approval pages keep the same sections in the same order, with the same sentences under After you allow", async () => {
  const pages = await bothPages(accountsOf(3));
  const sectionOrder = (lines: readonly string[]) =>
    [approvalLabels.identity, approvalLabels.duration, approvalLabels.after, approvalLabels.read].map(label => lines.indexOf(label));
  for (const [name, lines] of [["hosted", pages.hosted], ["console", pages.console]] as const) {
    const order = sectionOrder(lines);
    assert.ok(order.every(position => position >= 0), `${name} page shows every section`);
    assert.deepEqual([...order].sort((a, b) => a - b), order, `${name} page keeps identity, duration, after, read in order`);
  }

  const between = (lines: readonly string[]) =>
    lines.slice(lines.indexOf(approvalLabels.after) + 1, lines.indexOf(approvalLabels.read));
  const hostedAfter = between(pages.hosted);
  const consoleAfter = between(pages.console);
  // This app proved nothing, so the sentences about what it may keep say "This app", as the headline says "An app".
  assert.ok(hostedAfter.includes(approvalCopies("This app")));
  assert.deepEqual(hostedAfter, consoleAfter, "everything said under After you allow, including the held-data fold, matches");
});

test("both approval pages say the same headline and the same Allow button, and neither puts the app's name on Allow", async () => {
  const pages = await bothPages(accountsOf(3));
  const headline = (markup: string) => [...markup.matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/g)].map(match => match[1]!.replace(/<[^>]+>/g, "").trim());
  // This app proved nothing, so the name it gave is not DataConnect's headline.
  // Three data sources of one service are "data from 3 data sources" on both pages, never one of them named alone.
  assert.deepEqual(headline(pages.markup.hosted), ["An app wants to read data from 3 data sources"]);
  assert.deepEqual(headline(pages.markup.console), headline(pages.markup.hosted));
  for (const markup of [pages.markup.hosted, pages.markup.console]) {
    assert.doesNotMatch(markup, /aria-label="Allow /);
    assert.match(markup, new RegExp(`>${approvalLabels.allow}<`));
  }
});

/** Everything said under After you allow, including the held-data fold. */
const afterYouAllow = (lines: readonly string[]) => lines.slice(lines.indexOf(approvalLabels.after) + 1, lines.indexOf(approvalLabels.read));

// Risk: a name an app gave about itself, with nothing verified, became the headline DataConnect states ("Scene Assistant
// wants to read Steam") while a smaller section under it warned the name was not verified. Oracle: the headline each page
// draws, read through the real server page and the real console page, for one app that proved nothing and one that proved
// the address of its identity document.
test("both approval pages keep a claimed name out of the headline, and use it in the headline only once DataConnect vouches for it", async () => {
  const headline = (markup: string) => [...markup.matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/g)].map(match => match[1]!.replace(/<[^>]+>/g, "").trim());

  const named = await bothPages(accountsOf(3));
  for (const [name, lines] of [["hosted", named.hosted], ["console", named.console]] as const) {
    assert.deepEqual(headline(named.markup[name]), ["An app wants to read data from 3 data sources"], `${name} page: an unverified name is not the headline`);
    assert.ok(lines.some(line => line.startsWith("Says it is Scene Assistant.")), `${name} page keeps the claimed name under Who is asking`);
    assert.ok(!lines.some(line => /^Scene Assistant wants to read/.test(line)), `${name} page never states the claimed name as a fact`);
    const after = afterYouAllow(lines);
    assert.ok(after.some(line => line.startsWith("This app ")), `${name} page: the consequence sentences say this app`);
    assert.ok(!after.some(line => line.includes("Scene Assistant")), `${name} page: the consequence sentences repeat no claimed name`);
  }

  const vouched = await bothPages(accountsOf(3), undefined, VOUCHED);
  for (const name of ["hosted", "console"] as const) {
    assert.deepEqual(headline(vouched.markup[name]), ["Scene Assistant wants to read data from 3 data sources"], `${name} page: a vouched name is the headline`);
    const after = afterYouAllow(vouched[name]);
    assert.ok(after.some(line => line.startsWith("Removing access stops new reads. Scene Assistant may keep")), `${name} page: a vouched name is used in the consequence sentences`);
  }
});

// Risk: the server page set apart the first letters of "An app wants to read Steam" as a bold name when the app had called
// itself "An", because it checked the claimed name, not the name DataConnect vouches for. Oracle: the real server page.
test("the server page sets a name apart in the headline only when the headline states a vouched name", async () => {
  const claimedAn = { client: { ...CLIENT, client_display: { name: "An" } }, query: QUERY };
  const unvouched = await bothPages(accountsOf(1), undefined, claimedAn);
  assert.match(unvouched.markup.hosted, /<h1>An app wants to read Steam<\/h1>/, "no part of the generic headline is set apart as a name");
  const vouched = await bothPages(accountsOf(1), undefined, VOUCHED);
  assert.match(vouched.markup.hosted, /<h1><bdi>Scene Assistant<\/bdi> wants to read Steam<\/h1>/);
});

// A type with no copied records is still offered and still counted: "N of M" never shrinks because a type is empty.
// A count that was not read is not a zero, so it gets no note and no number.
test("both approval pages note a type with nothing copied, keep it selectable and keep it in the count", async () => {
  const pages = await bothPages(accountsOf(2), async ({ connectorInstanceId }) => (connectorInstanceId === "cin_steam_1" ? ["wishlist", "friends"] : []));
  for (const [name, lines, markup] of [
    ["server page", pages.hosted, pages.markup.hosted],
    ["console page", pages.console, pages.markup.console],
  ] as const) {
    const text = lines.join("\n");
    assert.equal(text.match(new RegExp(approvalNothingCopied, "g"))?.length, 2, `${name}: only the two types read as empty carry the note`);
    assert.deepEqual(
      rowsOf(lines).counts,
      [approvalTypeCount(0, STREAMS.length), approvalTypeCount(0, STREAMS.length)],
      `${name}: every offered type counts, including the ones with nothing copied`,
    );
    const boxes = markup.match(/<input[^>]*type="checkbox"[^>]*>/g) ?? [];
    assert.ok(boxes.length >= STREAMS.length * 2, `${name}: every type has a checkbox`);
    assert.equal(boxes.some((box) => /\sdisabled/.test(box)), false, `${name}: a type with nothing copied is not disabled`);
    const emptyNotes = [...markup.matchAll(/<span[^>]*id="([^"]+-empty)"[^>]*>/g)].map(match => match[1]);
    const checkboxDescriptions = boxes.map(box => box.match(/aria-describedby="([^"]+)"/)?.[1]?.split(" ") ?? []);
    assert.equal(emptyNotes.length, 2);
    for (const id of emptyNotes) {
      assert.ok(id);
      assert.ok(checkboxDescriptions.some(ids => ids.includes(id)), `${name}: the checkbox announces its empty status`);
    }
  }
});

test("both approval pages say nothing about types whose count could not be read", async () => {
  const pages = await bothPages(accountsOf(2), async () => {
    throw new Error("counts unavailable");
  });
  for (const [name, lines] of [
    ["server page", pages.hosted],
    ["console page", pages.console],
  ] as const) {
    assert.equal(lines.join("\n").includes(approvalNothingCopied), false, `${name}: an unread count is not "${approvalNothingCopied}"`);
    assert.deepEqual(
      rowsOf(lines).counts,
      [approvalTypeCount(0, STREAMS.length), approvalTypeCount(0, STREAMS.length)],
      `${name}: the count is unchanged when counts are unread`,
    );
  }
});

// T5/T1: the scope fold draws the page chevron (not the native triangle, and
// not an empty span), Technical details is the quiet grey underlined link on
// every server page variant, and the console review branch names ticked
// sources a search hides, with Show all, above the list.
test("the scope fold draws the page chevron and Technical details is the quiet link on every server page", async () => {
  const pages = await bothPages(accountsOf(2));
  assert.match(
    pages.markup.hosted,
    /<svg class="hosted-ui-disclosure-chevron" data-approval-chevron[^>]*><path d="M3 1 L7 5 L3 9"/,
    "the fold chevron is the source-row mark, drawn",
  );
  assert.doesNotMatch(
    pages.markup.hosted,
    /\[data-approval-foot="technical"\] > summary \{/,
    "the Technical details rule no longer lives in the picker-only styles",
  );
  const shared = readFileSync(
    new URL("../../../../../reference-implementation/server/hosted-ui.ts", import.meta.url),
    "utf8",
  );
  assert.match(shared, /details\[open\] > summary \[data-approval-chevron\] \{\s*transform: rotate\(90deg\);/, "the chevron turns when the fold opens");
  assert.match(
    shared,
    /\[data-approval-foot="technical"\] > summary,[\s\S]*?color: var\(--muted-foreground\);[\s\S]*?text-decoration: underline;/,
    "the shared stylesheet greys and underlines the Technical details summary (picker and batch)",
  );
  assert.match(shared, /p\[data-approval-foot="technical"\] > a/, "the single-request Technical details link is styled too");
  const client = readFileSync(new URL("./consent-screen-client.tsx", import.meta.url), "utf8");
  const reviewBranch = client.slice(client.indexOf("review.facts.breadth"), client.indexOf("<ReviewSourceRow"));
  assert.match(reviewBranch, /hiddenTickedSummary/, "the review branch names ticked sources the search hides");
  assert.match(reviewBranch, /onClick=\{clearSearch\}>Show all</, "the review branch offers Show all above the list");
});
