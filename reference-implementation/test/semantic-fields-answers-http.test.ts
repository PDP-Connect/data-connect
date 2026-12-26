// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Every route that names the fields searched by meaning, and the searches
// themselves, asked by the same caller after a stream changed those fields.
import assert from "node:assert/strict";
import test from "node:test";
import { getConnectorManifest, registerConnector } from "../server/auth.ts";
import { semanticIndexBackfillForManifest } from "../server/search-semantic.ts";
import { withContentDeclarationVersion } from "./helpers/fixture-source-declaration.ts";
import { CONNECTOR_ID, INTERNAL_A, makeFixture, type Reply } from "./helpers/pairwise-rs-read-fixture.ts";

interface StreamAnswer {
  field_capabilities: Record<string, { semantic_search: { usable: boolean } }>;
  name: string;
  query: { search?: { semantic_fields?: string[] } };
}

function searchable(stream: StreamAnswer | undefined): string[] {
  return Object.entries(stream?.field_capabilities ?? {})
    .filter(([, capability]) => capability.semantic_search.usable)
    .map(([field]) => field)
    .sort();
}

test("schema, stream metadata and both searches agree on an older field", async (t) => {
  const fx = await makeFixture(t, { semanticCrossStreamDisabled: true });
  async function declare(semanticFields: string[]) {
    const changed = structuredClone(await getConnectorManifest(CONNECTOR_ID)) as unknown as {
      source_declaration: { streams: Record<string, unknown>[] };
      streams: Record<string, unknown>[];
    };
    for (const stream of [...changed.streams, ...changed.source_declaration.streams]) {
      if (stream.name === "top_artists") stream.query = { search: { semantic_fields: semanticFields } };
    }
    const manifest = withContentDeclarationVersion(changed);
    await registerConnector(manifest as never, { backfillRetrievalIndexes: false });
    await semanticIndexBackfillForManifest({
      manifest: { ...manifest, connector_instance_id: INTERNAL_A } as never,
      orphanStreamCleanup: false,
    });
  }
  await declare(["name"]);
  // The records hold no text in the new field, so their entries of the older one stay.
  await declare(["connection_id"]);

  const schemaStream = (reply: Reply) => {
    assert.equal(reply.status, 200, reply.text);
    const { connectors } = reply.body as unknown as { connectors: { streams: StreamAnswer[] }[] };
    return connectors.flatMap((connector) => connector.streams).find((stream) => stream.name === "top_artists");
  };
  const ownerSchema = schemaStream(await fx.owner("/v1/schema"));
  const metadata = await fx.owner(`/v1/streams/top_artists?connector_id=${CONNECTOR_ID}`);
  assert.equal(metadata.status, 200, metadata.text);
  for (const answer of [ownerSchema, metadata.body as unknown as StreamAnswer]) {
    assert.deepEqual(searchable(answer), ["connection_id", "name"]);
    assert.deepEqual(answer?.query.search?.semantic_fields, ["connection_id", "name"]);
  }
  assert.deepEqual(searchable(schemaStream(await fx.client("/v1/schema"))), ["connection_id", "name"]);

  for (const path of ["/v1/search/semantic", "/v1/search/hybrid"]) {
    const reply = await fx.client(`${path}?q=application+A&streams=top_artists`);
    assert.equal(reply.status, 200, reply.text);
    const hits = reply.body.data as { matched_fields: string[] }[];
    assert.ok(hits.some((hit) => hit.matched_fields.includes("name")), reply.text);
    assert.ok(hits.every((hit) => hit.matched_fields.every((field) => ["connection_id", "name"].includes(field))));
  }
});
