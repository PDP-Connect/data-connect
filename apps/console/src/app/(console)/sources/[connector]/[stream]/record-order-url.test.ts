// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { firstRecordPageParam, recordOrderHref } from "./record-order-url.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROUTE_READS_ORDER = /readRecordOrder\(resolvedSearchParams\.order\)/;
const QUERY_RECORDS_RECEIVES_ORDER = /order,\s*\n\s*\}\)/;
const SORT_PILL = /<FilterPill\s+label="Sort"/;
const NEWEST_OPTION = /"Newest first"/;
const OLDEST_OPTION = /"Oldest first"/;
const WRITES_ORDER_PARAMETER = /params\.set\("order", order\)/;

test("changing record order keeps column and field-filter choices and starts at the first page", () => {
  const href = recordOrderHref(
    "/data-sources/spotify/artists",
    "columns=name%2Cfollowers&filter%5Bowner_id%5D=tim&cursors=cursor-2&order=asc",
    "desc"
  );
  const url = new URL(href, "https://example.test");

  assert.equal(url.searchParams.get("order"), "desc");
  assert.equal(url.searchParams.get("columns"), "name,followers");
  assert.equal(url.searchParams.get("filter[owner_id]"), "tim");
  assert.equal(url.searchParams.has("cursors"), false);
});

test("repeated stream query values use the first value and an empty repeat has no value", () => {
  // Next supplies repeated query keys as arrays. The first value matches the URLSearchParams.get() contract;
  // the stream page then parses commas only inside that selected cursor/column value.
  assert.equal(firstRecordPageParam(["cursor-a,cursor-b", "ignored-cursor"]), "cursor-a,cursor-b");
  assert.equal(firstRecordPageParam(["name,created_at", "ignored-column"]), "name,created_at");
  assert.equal(firstRecordPageParam([""]), "");
  assert.equal(firstRecordPageParam([]), undefined);
  assert.equal(firstRecordPageParam(undefined), undefined);
});

test("the kind page exposes newest-first and oldest-first through the existing order query", async () => {
  const page = await readFile(`${HERE}../../../data-sources/[connector]/[stream]/page.tsx`, "utf8");
  const orderUrl = await readFile(`${HERE}record-order-url.ts`, "utf8");

  // data-pages.md, decision 2: the sort pill drives the existing order parameter.
  assert.match(page, ROUTE_READS_ORDER);
  assert.match(page, /firstRecordPageParam\(resolvedSearchParams\.columns\)/);
  assert.match(page, /firstRecordPageParam\(resolvedSearchParams\.cursors\)/);
  // data-pages.md, decision 2: the route passes that order to the existing query.
  assert.match(page, QUERY_RECORDS_RECEIVES_ORDER);
  // data-pages.md, decision 2: the order control is accessible and offers both directions.
  assert.match(page, SORT_PILL);
  assert.match(page, NEWEST_OPTION);
  assert.match(page, OLDEST_OPTION);
  // data-pages.md, decision 2: order changes write the existing URL parameter.
  assert.match(orderUrl, WRITES_ORDER_PARAMETER);
});
