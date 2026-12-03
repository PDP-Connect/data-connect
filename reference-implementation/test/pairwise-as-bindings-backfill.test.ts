// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
  backfillPairwiseBindingsAfterListen,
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
      listOwnerInstances: async () => [instance("a"), instance("b"), instance("c")],
      listOwnerSubjects: async () => ["owner-a"],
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

test("a backfill that cannot list the instances at all closes the listener and rethrows", async () => {
  const { sources: s } = sources({
    listOwnerSubjects: async () => {
      throw new Error("the store is down");
    },
  });
  let closed = 0;
  await assert.rejects(
    backfillPairwiseBindingsAfterListen(createPairwiseBindingProducer(s), async () => {
      closed += 1;
    }),
    /the store is down/
  );
  assert.equal(closed, 1);
});

test("a backfill that completes leaves the listener open", async () => {
  const { sources: s } = sources({});
  let closed = 0;
  await backfillPairwiseBindingsAfterListen(createPairwiseBindingProducer(s), async () => {
    closed += 1;
  });
  assert.equal(closed, 0);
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
