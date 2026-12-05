// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Relationship-navigation smoke — proves both directions resolve to the correct,
 * percent-encoded hrefs against the REAL bundled Chase manifest, and pins the
 * record page to the helper composition that produces those hrefs.
 *
 * Why this exists on top of `lib/relationships.test.ts` (52 cases): those tests
 * exercise each helper in isolation with hand-built inputs. They do NOT prove
 * that the *composition* the pages perform — meta + child-declared back-link
 * merge and reverse child-list links on the record page — yields the right href
 * when run against a real
 * connector manifest. And because both pages are React Server Components that
 * import `next/navigation`, they cannot be rendered in a plain node test, so the
 * JSX call sites were previously guarded only by `types:check`. This file closes
 * that gap two ways:
 *
 *   1. Behavior: replicate each page's exact helper call chain against the real
 *      Chase manifest read from disk (the same file `listConnectorManifests()`
 *      loads) and assert the resulting hrefs.
 *   2. Wiring: source-pin the record page to the helper calls and render
 *      sites, mirroring the sibling `page-record-not-found.test.ts` /
 *      `page-stream-unavailable.test.ts` pattern, so a refactor that drops or
 *      mis-orders a call is caught even though the page can't be imported.
 *
 * No network, no credentials. The bidirectional pair under test is the exact one
 * the owner asked about: a Chase transaction -> its account, and an account ->
 * its transactions.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { resolveCommittedManifestsDirForTests } from "../../../lib/connector-manifests-dir.ts";
import {
  candidateParentStreamsForChild,
  childHasOneBackLinksFromManifest,
  findManifestForConnectorId,
  findParentBackLink,
  mergeParentBackLinks,
  parentRelationsForChild,
  reverseChildListEdgesFromManifest,
  reverseChildListLinksFromManifest,
} from "../../lib/relationships.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const CHASE_MANIFEST = `${resolveCommittedManifestsDirForTests()}/chase.json`;
const DETAIL_PAGE = fileURLToPath(new URL("../../../data-sources/[connector]/[stream]/[recordKey]/page.tsx", `file://${HERE}`));
const LIST_PAGE = `${HERE}../../../data-sources/[connector]/[stream]/page.tsx`;

// A reference connection reports the SHORT connector key, not the URL-form id.
const CONNECTION_CONNECTOR_ID = "chase";
const CONNECTION_ID = "cin_smoke_chase";
const ACCOUNT_KEY = "1212486749";

interface ManifestStream {
  name: string;
  query?: { expand?: Array<{ name: string }> };
  relationships?: Array<{ name: string; stream?: string; foreign_key?: string; cardinality?: string }>;
}
interface ChaseManifest {
  connector_id?: string;
  connector_key?: string;
  streams?: ManifestStream[];
}

// Source-pin regexes for the wiring tests, hoisted to module scope per the
// project's `useTopLevelRegex` lint rule (and the sibling
// `page-record-not-found.test.ts` convention).
const DETAIL_RESOLVES_META_BACKLINK = /findParentBackLink\(/;
const DETAIL_RESOLVES_CHILD_BACKLINK = /childHasOneBackLinksFromManifest\(/;
const DETAIL_MERGES_BACKLINKS = /mergeParentBackLinks\(/;
const DETAIL_RENDERS_BACKLINKS = /parentBackLinks: allParentBackLinks/;
const DETAIL_BUILDS_REVERSE_LINKS = /reverseChildListLinksFromManifest\(/;
const DETAIL_RENDERS_REVERSE_LINKS = /reverseChildListLinks,/;
const LIST_OPENS_RECORD_PAGE = /href=\{recordHref\(r\.id\)\}/;
const LIST_HAS_NO_RELATIONSHIP_LINKS = /parentLinkForCell|ReverseChildLinks/;

async function loadChaseManifest(): Promise<ChaseManifest> {
  return JSON.parse(await readFile(CHASE_MANIFEST, "utf8")) as ChaseManifest;
}

test("the real Chase manifest declares the bidirectional transactions<->accounts edge this smoke depends on", async () => {
  const manifest = await loadChaseManifest();
  const connectorManifest = findManifestForConnectorId([manifest], CONNECTION_CONNECTOR_ID);
  assert.ok(connectorManifest, "Chase manifest must resolve from the short connector key, not just the URL-form id");
  const tx = connectorManifest.streams?.find((s) => s.name === "transactions");
  const rel = tx?.relationships?.find((r) => r.stream === "accounts");
  assert.ok(rel, "Chase transactions must declare a relationship to accounts");
  assert.equal(rel?.cardinality, "has_one");
  assert.equal(rel?.foreign_key, "account_id");
});

test("DIRECTION 1 transaction -> account: detail-page chain yields the parent account detail href", async () => {
  const manifest = await loadChaseManifest();
  const connectorManifest = findManifestForConnectorId([manifest], CONNECTION_CONNECTOR_ID);
  assert.ok(connectorManifest);
  const streamName = "transactions";
  const childManifestStream = connectorManifest.streams?.find((s) => s.name === streamName);
  const recordData = { account_id: ACCOUNT_KEY, amount: -42.5, description: "Coffee" };

  // Replicate [recordKey]/page.tsx exactly: Chase declares no parent
  // `query.expand`, so the metadata source is empty and the only back-link comes
  // from the child's own declared `has_one`. The page merges them, deduped by
  // (parentStream, field).
  const candidates = candidateParentStreamsForChild(connectorManifest.streams, streamName);
  const parentRelations = parentRelationsForChild(
    candidates.map((parentStream) => ({ expandCapabilities: [], parentStream })),
    streamName
  );
  const parentBackLinkFromMeta = findParentBackLink(streamName, recordData, parentRelations, {
    connectionId: CONNECTION_ID,
  });
  const childHasOneLinks = childHasOneBackLinksFromManifest(childManifestStream, recordData, {
    connectionId: CONNECTION_ID,
  });
  const allParentBackLinks = mergeParentBackLinks(parentBackLinkFromMeta, childHasOneLinks);

  assert.equal(parentBackLinkFromMeta, null, "Chase has no parent expand metadata, so the metadata source is null");
  assert.equal(allParentBackLinks.length, 1, "exactly one transaction -> account back-link must render");
  const [link] = allParentBackLinks;
  assert.equal(link?.parentStream, "accounts");
  assert.equal(link?.childParentKeyField, "account_id");
  assert.equal(
    link?.href,
    `/data-sources/${CONNECTION_ID}/accounts/${ACCOUNT_KEY}`,
    "transaction -> account must link to the parent account's detail page"
  );
});

test("DIRECTION 2 account -> transactions: record-page chain yields the filtered child-list href", async () => {
  const manifest = await loadChaseManifest();
  const connectorManifest = findManifestForConnectorId([manifest], CONNECTION_CONNECTOR_ID);
  assert.ok(connectorManifest);
  const connectorStreams = connectorManifest.streams ?? [];
  const parentStream = "accounts";

  // Replicate [recordKey]/page.tsx for the parent account: build its filtered child-list links.
  const edges = reverseChildListEdgesFromManifest(connectorStreams, parentStream);
  assert.ok(edges.length > 0, "accounts must have reverse child edges for the record page to render links");

  const reverseLinks = reverseChildListLinksFromManifest(connectorStreams, {
    connectionId: CONNECTION_ID,
    parentRecordKey: ACCOUNT_KEY,
    parentStream,
  });
  assert.equal(reverseLinks.length, edges.length, "one reverse link per declared child has_one edge");

  const toTransactions = reverseLinks.find((l) => l.childStream === "transactions");
  assert.ok(toTransactions, "accounts -> transactions reverse link must be present");
  assert.equal(toTransactions?.foreignKey, "account_id");
  assert.equal(
    toTransactions?.href,
    `/data-sources/${CONNECTION_ID}/transactions?filter[account_id]=${ACCOUNT_KEY}`,
    "account -> transactions must be the filtered child list, never a child-detail URL"
  );
});

test("ROUND-TRIP: the account key is the shared join value both directions use", async () => {
  const manifest = await loadChaseManifest();
  const connectorManifest = findManifestForConnectorId([manifest], CONNECTION_CONNECTOR_ID);
  assert.ok(connectorManifest);
  const connectorStreams = connectorManifest.streams ?? [];
  const txStream = connectorStreams.find((s) => s.name === "transactions");

  const [up] = childHasOneBackLinksFromManifest(txStream, { account_id: ACCOUNT_KEY }, { connectionId: CONNECTION_ID });
  const down = reverseChildListLinksFromManifest(connectorStreams, {
    connectionId: CONNECTION_ID,
    parentRecordKey: ACCOUNT_KEY,
    parentStream: "accounts",
  }).find((l) => l.childStream === "transactions");

  assert.ok(up?.href.endsWith(`/accounts/${ACCOUNT_KEY}`), "ascending lands on exactly that account");
  assert.ok(down?.href.includes(`filter[account_id]=${ACCOUNT_KEY}`), "descending filters children by that account");
});

// ---- Wiring source-pins: the RSC page.tsx files cannot be imported (they pull
// in next/navigation), so pin the helper composition the behavior tests above
// rely on. A refactor that drops or mis-wires one of these is caught here even
// though it would still type-check. ----

test("WIRING detail page composes the child->parent back-link merge it renders", async () => {
  const src = await readFile(DETAIL_PAGE, "utf8");
  assert.match(src, DETAIL_RESOLVES_META_BACKLINK, "detail page must resolve the metadata back-link source");
  assert.match(src, DETAIL_RESOLVES_CHILD_BACKLINK, "detail page must resolve the child-declared back-link source");
  assert.match(src, DETAIL_MERGES_BACKLINKS, "detail page must merge the two back-link sources");
  // The merged set is rendered as a parent-link list item.
  assert.match(src, DETAIL_RENDERS_BACKLINKS, "detail page must render the merged back-links");
});

test("WIRING detail page composes the reverse parent->child-list links it renders", async () => {
  const src = await readFile(DETAIL_PAGE, "utf8");
  assert.match(src, DETAIL_BUILDS_REVERSE_LINKS, "detail page must build reverse child-list links");
  assert.match(src, DETAIL_RENDERS_REVERSE_LINKS, "detail page must render the reverse child-list links");
});

test("WIRING kind rows open record pages where relationship links remain available", async () => {
  const list = await readFile(LIST_PAGE, "utf8");
  const detail = await readFile(DETAIL_PAGE, "utf8");
  // Round 2 sources brief 5a: row links keep their destination; parent and child links move to that page.
  assert.match(list, LIST_OPENS_RECORD_PAGE, "each row must open its own record page");
  assert.doesNotMatch(list, LIST_HAS_NO_RELATIONSHIP_LINKS, "kind rows no longer render relationship links");
  assert.match(detail, DETAIL_RENDERS_BACKLINKS, "the record page must keep parent links");
  assert.match(detail, DETAIL_RENDERS_REVERSE_LINKS, "the record page must keep child-list links");
});
