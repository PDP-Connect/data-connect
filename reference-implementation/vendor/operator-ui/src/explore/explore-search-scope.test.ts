// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A search inside chosen sources and kinds is narrowed by the server, before it ranks. Explore must send the choice with
 * every search it makes, and may say "nothing matched" only when the server looked at everything in the choice.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DashboardDataSource } from "../lib/data-source.ts";
import type { RefConnectorIdentitySummary } from "../lib/ref-client.ts";
import type { SearchResultHit, SearchResultPage, SearchScope } from "../lib/rs-client.ts";
import { assembleExplorerData } from "./explore-data-assembler.ts";
import { mockListConnectorSummaries } from "./test-mock-connector-summaries.ts";

const EVERYTHING: SearchScope = { connections: [], excludeConnections: [], excludeStreams: [], streams: [] };

const summaries = ["ynab", "chase", "gmail"].map(
  (id): RefConnectorIdentitySummary => ({
    connection_id: `cin_${id}`,
    connector_display_name: id,
    connector_id: id,
    connector_instance_id: `cin_${id}`,
    display_name: id,
    membership_state: "complete",
    streams: ["items", "notes"],
  })
);

function hit(connectorId: string): SearchResultHit {
  return {
    connection_id: `cin_${connectorId}`,
    connector_id: connectorId,
    emitted_at: "2026-01-01T00:00:00Z",
    matched_fields: [],
    object: "search_result",
    record_key: `${connectorId}_1`,
    stream: "items",
  };
}

function page(data: SearchResultHit[], complete = true): SearchResultPage {
  return {
    data,
    has_more: false,
    object: "list",
    recall: { complete, ranking_scope: complete ? "all_matches" : "candidate_window" },
  };
}

type Answer = () => Promise<SearchResultPage>;

/** Explore's data source with only the search in it, and the scope of each search that was made. */
function searching({ hybrid, words }: { hybrid?: Answer; words: Answer }) {
  const scopes: { kind: string; scope: SearchScope | undefined }[] = [];
  const ds = {
    getStreamMetadata: (_connector: string, stream: string) =>
      Promise.resolve({ field_capabilities: {}, name: stream, object: "stream_metadata" }),
    isHybridRetrievalAdvertised: () => Promise.resolve(hybrid !== undefined),
    isSemanticRetrievalAdvertised: () => Promise.resolve(false),
    kind: "live",
    listConnectorManifests: () =>
      Promise.resolve(summaries.map((s) => ({ connector_id: s.connector_id, streams: [{ name: "items" }, { name: "notes" }] }))),
    listConnectorSummaries: mockListConnectorSummaries(summaries as never),
    searchRecordsHybrid: (_q: string, opts?: { scope?: SearchScope }) => {
      scopes.push({ kind: "hybrid", scope: opts?.scope });
      return (hybrid as Answer)();
    },
    searchRecordsLexical: (_q: string, opts?: { order?: string; scope?: SearchScope }) => {
      scopes.push({ kind: opts?.order ?? "words", scope: opts?.scope });
      return words();
    },
  } as unknown as DashboardDataSource;
  return { ds, scopes };
}

const codes = (data: { warnings: readonly { code: string }[] }): string[] => data.warnings.map((warning) => warning.code);

for (const [name, params, expected] of [
  ["everything", {}, {}],
  ["one source", { connection: "cin_ynab" }, { connections: ["cin_ynab"] }],
  ["several sources", { connection: ["cin_ynab", "cin_chase"] }, { connections: ["cin_ynab", "cin_chase"] }],
  ["a kind", { stream: "notes" }, { streams: ["notes"] }],
  ["everything except a source", { xconnection: "cin_gmail" }, { excludeConnections: ["cin_gmail"] }],
  ["everything except a kind", { xstream: "items" }, { excludeStreams: ["items"] }],
] as const) {
  test(`every search is sent with its scope: ${name}`, async () => {
    const answer: Answer = () => Promise.resolve(page([hit("ynab"), hit("chase")]));
    const scope = { ...EVERYTHING, ...expected };
    const meaning = searching({ hybrid: answer, words: answer });
    await assembleExplorerData({ ...params, q: "coffee" }, meaning.ds, "https://rs.test");
    const recent = searching({ hybrid: answer, words: answer });
    await assembleExplorerData({ ...params, q: "coffee", search_sort: "recent" }, recent.ds, "https://rs.test");
    assert.ok(meaning.scopes.some(({ kind }) => kind === "hybrid"));
    assert.ok(recent.scopes.some(({ kind }) => kind === "recent"));
    for (const sent of [...meaning.scopes, ...recent.scopes]) {
      assert.deepEqual(sent.scope, scope, sent.kind);
    }
  });
}

const EMPTY: Answer = () => Promise.resolve(page([]));
for (const [name, answers, proven] of [
  ["words, all searched", { words: EMPTY }, true],
  ["words, not all searched", { words: () => Promise.resolve(page([], false)) }, false],
  ["meaning, and the words were all searched", { hybrid: EMPTY, words: EMPTY }, true],
  ["meaning, but the words were not all searched", { hybrid: EMPTY, words: () => Promise.resolve(page([], false)) }, false],
  ["meaning, and the search by words fails", { hybrid: EMPTY, words: () => Promise.reject(new Error("down")) }, false],
  ["the server answered for other sources", { words: () => Promise.resolve(page([hit("gmail")])) }, false],
] as const) {
  test(`an empty result ${proven ? "is proven" : "says that not everything was searched"}: ${name}`, async () => {
    const data = await assembleExplorerData({ connection: "cin_ynab", q: "coffee" }, searching(answers).ds, "https://rs.test");
    assert.equal(data.feed.length, 0);
    assert.equal(codes(data).includes("search_empty_unproven"), !proven);
  });
}

test("a search that found something does not say that not everything was searched", async () => {
  const words: Answer = () => Promise.resolve(page([hit("ynab")], false));
  const data = await assembleExplorerData({ connection: "cin_ynab", q: "coffee" }, searching({ words }).ds, "https://rs.test");
  assert.equal(data.feed.length, 1);
  assert.equal(codes(data).includes("search_empty_unproven"), false);
});
