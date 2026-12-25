// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The published API description must accept the answers that the server gives to an app and to the owner. An app may
 * check an answer against that description, or use a client generated from it. Core: "A client-token response MUST NOT
 * include `emitted_at`", so the description may not require the field in a search result.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { validateResponse } from "@pdpp/reference-contract";
import { Ajv2020 } from "ajv/dist/2020.js";

import { makeFixture } from "./helpers/pairwise-rs-read-fixture.ts";

const READS = [
  { id: "searchRecordsLexical", path: "/v1/search" },
  { id: "searchRecordsSemantic", path: "/v1/search/semantic" },
  { id: "searchRecordsHybrid", path: "/v1/search/hybrid" },
  { id: "listConnectors", path: "/v1/connectors" },
] as const;
const SEARCH_QUERY = "?q=unique%20application&streams[]=top_artists";

// The check against the packed contract below also covers the formats.
const ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: false });

/** The published schemas of one read: one in the public description, one in the full description. */
const published = (path: string) =>
  ["public", "full"].map((name) => {
    const file = new URL(`../openapi/reference-${name}.openapi.json`, import.meta.url);
    const { schema } = JSON.parse(readFileSync(file, "utf8")).paths[path].get.responses["200"].content["application/json"];
    // A shared part appears in several reads under one $id.
    return { name, validate: ajv.compile(JSON.parse(JSON.stringify(schema, (key, value) => (key === "$id" ? undefined : value)))) };
  });

test("the published description accepts the answers of the read API", async (t) => {
  const fx = await makeFixture(t, { searchableHiddenFields: true });
  for (const reader of ["client", "owner"] as const) {
    await t.test(reader === "client" ? "as an app reads them" : "as the owner reads them", async () => {
      for (const { id, path } of READS) {
        const isSearch = path.startsWith("/v1/search");
        const reply = await fx[reader](isSearch ? `${path}${SEARCH_QUERY}` : path);
        assert.equal(reply.status, 200, reply.text);
        const data = reply.body.data as object[];
        assert.ok(data.length > 0, `${path} finds something`);
        if (isSearch) {
          for (const hit of data) assert.equal("emitted_at" in hit, reader === "owner", path);
        }
        for (const { name, validate } of published(path)) {
          validate(reply.body);
          assert.deepEqual(validate.errors ?? [], [], `${path} in the ${name} description`);
        }
        assert.deepEqual(validateResponse(id, { body: reply.body, status: 200 }), { ok: true, skipped: false }, path);
      }
    });
  }
});
