// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A client identity document belongs to the person who made it. With two people
 * on one install, one person's reads, list and delete never reach the other's
 * document, a document cannot be made without a person, and only the client
 * lookup (a client id this server issued) reads a document without one.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  createCimdDocument,
  deleteCimdDocument,
  getCimdDocument,
  getCimdDocumentInstanceWide,
  listCimdDocuments,
} from "../server/auth.ts";
import { closeDb, initDb } from "../server/db.ts";
import { systemScope } from "../server/person-scope.ts";
import { scopeFor } from "./helpers/scope-for.ts";

const A = "person_a_cimd";
const B = "person_b_cimd";

test("one person's client identity documents are invisible and undeletable to the other", async (t) => {
  initDb(":memory:");
  t.after(() => closeDb());
  const docA = await createCimdDocument({ clientName: "A's app", redirectUris: ["http://127.0.0.1/a"], scope: scopeFor(A) });
  const docB = await createCimdDocument({ clientName: "B's app", redirectUris: ["http://127.0.0.1/b"], scope: scopeFor(B) });

  assert.equal(await getCimdDocument(docA, scopeFor(B)), null, "B reads A's document");
  assert.ok(await getCimdDocument(docA, scopeFor(A)), "A reads their own document");
  assert.deepEqual((await listCimdDocuments(scopeFor(B))).map((d) => d.document_id), [docB]);
  assert.deepEqual((await listCimdDocuments(scopeFor(A))).map((d) => d.document_id), [docA]);

  await assert.rejects(() => deleteCimdDocument(docA, { scope: scopeFor(B) }), /not found/);
  assert.ok(await getCimdDocument(docA, scopeFor(A)), "B's delete left A's document in place");

  const forClientLookup = await getCimdDocumentInstanceWide(docA, systemScope("test: client lookup by issued id"));
  assert.equal(forClientLookup?.document_id, docA, "the client lookup still resolves the issued id");
});

test("a client identity document cannot be made or read without a minted scope", async () => {
  const forged = { kind: "person", personId: A, source: "owner_session" } as never;
  await assert.rejects(() => createCimdDocument({ clientName: "x", scope: forged }), /person scope is required/);
  await assert.rejects(() => getCimdDocument("cimd_x", forged), /person scope is required/);
  await assert.rejects(() => listCimdDocuments(forged), /person scope is required/);
  await assert.rejects(() => getCimdDocumentInstanceWide("cimd_x", forged), /storage scope is required/);
});
