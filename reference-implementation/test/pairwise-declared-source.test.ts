// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { closeDb, initDb } from "../server/db.ts";
import { declaredSourceForConnector } from "../server/index.ts";
import { createPairwiseBindingProducer } from "../server/pairwise-as-bindings.ts";
import { systemScope } from "../server/person-scope.ts";
import { PairwiseAsIdentityContextSlot } from "../server/pairwise-as-context.ts";

const manifest = { source_declaration: { declaration_version: "v1", source: { id: "source-a" } } };

test("a registered connector with a declaration declares its source", async () => {
  assert.deepEqual(await declaredSourceForConnector("c", null, async () => manifest), {
    declarationVersion: "v1",
    sourceId: "source-a",
  });
});

test("a connector that is not registered declares nothing", async () => {
  const notFound = Object.assign(new Error("Unknown connector: c"), { code: "not_found" });
  assert.equal(await declaredSourceForConnector("c", null, async () => Promise.reject(notFound)), null);
});

test("a manifest without a declaration declares nothing", async () => {
  assert.equal(await declaredSourceForConnector("c", null, async () => ({}), async () => null), null);
});

test("failing to read the manifest is a failure, not an undeclared connector", async () => {
  await assert.rejects(
    declaredSourceForConnector("c", null, async () => Promise.reject(new Error("storage is down"))),
    /storage is down/u
  );
});

test("a declaration-less install does not hide the accepted registry source", async () => {
  const original = "https://registry.pdpp.dev/connectors/amazon";
  const installed = { connector_id: "amazon", manifest_uri: original };
  const retained = {
    ...installed,
    source_declaration: { declaration_version: "retained-v1", source: { id: original } },
  };
  const declared = await declaredSourceForConnector(
    "amazon",
    null,
    async (id) => {
      assert.equal(id, "amazon");
      return installed;
    },
    async (id) => {
      assert.equal(id, "amazon");
      return retained;
    }
  );
  assert.deepEqual(declared, { declarationVersion: "retained-v1", sourceId: original });
});

test("an already declared installed source never consults the registry fallback", async () => {
  assert.deepEqual(
    await declaredSourceForConnector("c", null, async () => manifest, async () => {
      assert.fail("an installed declaration must not be overridden");
    }),
    { declarationVersion: "v1", sourceId: "source-a" }
  );
});

test("owner introspection issues a handle under the retained source, without moving it", async () => {
  const issuer = "https://as.example";
  const subject = "fixture-owner";
  const instance = "cin_declaration_fallback";
  const retainedId = "https://registry.pdpp.dev/connectors/amazon";
  initDb(":memory:");
  try {
    const context = new PairwiseAsIdentityContextSlot();
    await context.initializeFromStorage(systemScope("pairwise declared source test"), issuer);
    const producer = createPairwiseBindingProducer({
      context,
      declaredSource: async (id) => declaredSourceForConnector(
        id,
        null,
        async () => ({ connector_id: "amazon" }),
        async () => ({
          connector_id: "amazon",
          source_declaration: { declaration_version: "retained-v1", source: { id: retainedId } },
        })
      ),
      getInstance: async () => null,
      listInstanceOwners: async () => [],
      listOwnerInstances: async () => [{
        connectorId: "amazon",
        connectorInstanceId: instance,
        ownerSubjectId: subject,
        revokedAt: null,
        status: "active",
      }],
    });
    const ownerInfo = await producer.attach({ active: true, pdpp_token_kind: "owner", subject_id: subject });
    const bindings = ownerInfo.pdpp_instance_bindings as Array<{
      instance_id: string;
      rs_instance: string;
      source_id: string;
    }>;
    assert.equal(bindings.length, 1);
    assert.equal(bindings[0]?.source_id, retainedId);
    assert.equal(bindings[0]?.rs_instance, instance);
    assert.match(bindings[0]?.instance_id ?? "", /^inst_v1_/);
  } finally {
    closeDb();
  }
});
