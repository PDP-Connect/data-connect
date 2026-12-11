// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { closeDb, initDb } from "../server/db.ts";
import { readPairwiseAsInstanceAuthority, recordPairwiseAsInstanceAuthority } from "../server/pairwise-as-context.ts";
import {
  createPairwiseBindingProducer,
  type PairwiseBindingInstance,
  type PairwiseBindingSources,
} from "../server/pairwise-as-bindings.ts";

const instance = (id: string): PairwiseBindingInstance => ({
  connectorId: `connector-${id}`,
  connectorInstanceId: `cin_${id}`,
  ownerSubjectId: "owner-a",
  revokedAt: null,
  status: "active",
});

function sources(overrides: Partial<PairwiseBindingSources> & { failFor?: string }): {
  seen: string[];
  sources: PairwiseBindingSources;
} {
  const seen: string[] = [];
  return {
    seen,
    sources: {
      context: {} as PairwiseBindingSources["context"],
      declaredSource: async (connectorId) => {
        seen.push(connectorId);
        if (connectorId === `connector-${overrides.failFor}`) {
          throw new Error("this connector's manifest could not be read");
        }
        return null;
      },
      getInstance: async () => null,
      listAllInstances: async () => [instance("a"), instance("b"), instance("c")],
      listOwnerInstances: async () => [instance("a"), instance("b"), instance("c")],
      ...overrides,
    },
  };
}

test("one instance whose authority cannot be recorded does not stop the backfill, and its failure is handed on", async () => {
  const { seen, sources: s } = sources({ failFor: "b" });
  const failures: string[] = [];
  const producer = createPairwiseBindingProducer(s, {
    onBackfillError: (failed, error) => void failures.push(`${failed.connectorInstanceId}: ${(error as Error).message}`),
  });
  await producer.backfill();
  assert.deepEqual(seen, ["connector-a", "connector-b", "connector-c"], "every instance is tried, the one after the failure too");
  assert.deepEqual(failures, ["cin_b: this connector's manifest could not be read"]);
});

test("before the identity context is ready, an introspection gets no bindings and no handle is invented", async () => {
  const { sources: s } = sources({});
  const { PairwiseAsIdentityContextSlot } = await import("../server/pairwise-as-context.ts");
  const producer = createPairwiseBindingProducer({ ...s, context: new PairwiseAsIdentityContextSlot() });
  const info = {
    active: true,
    client_id: "client-a",
    grant: { source: { id: "source-a" }, source_declaration: { version: "1" }, streams: [{ instance_ids: [], name: "items" }] },
    pdpp_token_kind: "client",
    subject_id: "owner-a",
  };
  const attached = await producer.attach(info);
  assert.equal("pdpp_instance_bindings" in attached, false, "the RS reads an absent binding as grant_invalid (403)");
  const owner = await producer.attach({ active: true, pdpp_token_kind: "owner", subject_id: "owner-a" });
  assert.equal("pdpp_instance_bindings" in owner, false);
});

function infoFor(instanceId: string) {
  return {
    active: true,
    client_id: "client-a",
    grant: { source: { id: "source-a" }, source_declaration: { version: "v1" }, streams: [{ instance_ids: [instanceId], name: "items" }] },
    pdpp_token_kind: "client",
    subject_id: "owner-a",
  };
}

test("a storage error while building bindings returns the answer unchanged and is handed on", async () => {
  const failures: unknown[] = [];
  const { sources: s } = sources({ getInstance: async () => { throw new Error("database is busy"); } });
  const { PairwiseAsIdentityContextSlot } = await import("../server/pairwise-as-context.ts");
  const context = new PairwiseAsIdentityContextSlot();
  context.ensureClientSector = async () => undefined;
  const producer = createPairwiseBindingProducer({ ...s, context }, { onAttachError: (_info, error) => void failures.push(error) });
  const info = infoFor("cin_a");
  assert.equal(await producer.attach(info), info, "the very answer given, not a copy with a new member");
  assert.equal(failures.length, 1);
  assert.match((failures[0] as Error).message, /database is busy/);
});

async function withAuthorityDb(run: () => Promise<void>) {
  initDb(":memory:");
  try {
    await run();
  } finally {
    closeDb();
  }
}

test("a retained authority that names the declared source is kept whatever aliases it carries", () =>
  withAuthorityDb(async () => {
    await recordPairwiseAsInstanceAuthority({
      acceptedLegacySourceAliases: ["legacy-source"],
      canonicalSourceId: "source-a",
      declarationVersion: "v1",
      internalInstanceId: "cin_a",
      subjectId: "owner-a",
    });
    const failures: string[] = [];
    const { sources: s } = sources({
      declaredSource: async () => ({ declarationVersion: "v1", sourceId: "source-a" }),
      listAllInstances: async () => [instance("a")],
    });
    await createPairwiseBindingProducer(s, { onBackfillError: (_i, e) => void failures.push((e as Error).message) }).backfill();
    assert.deepEqual(failures, []);
    const kept = await readPairwiseAsInstanceAuthority("cin_a", "owner-a", "v1");
    assert.deepEqual(kept?.acceptedLegacySourceAliases, ["legacy-source"]);
  }));

test("a retained authority that names a different source is a conflict", () =>
  withAuthorityDb(async () => {
    await recordPairwiseAsInstanceAuthority({
      canonicalSourceId: "source-other",
      declarationVersion: "v1",
      internalInstanceId: "cin_a",
      subjectId: "owner-a",
    });
    const failures: string[] = [];
    const { sources: s } = sources({
      declaredSource: async () => ({ declarationVersion: "v1", sourceId: "source-a" }),
      listAllInstances: async () => [instance("a")],
    });
    await createPairwiseBindingProducer(s, { onBackfillError: (_i, e) => void failures.push((e as Error).message) }).backfill();
    assert.equal(failures.length, 1);
  }));
