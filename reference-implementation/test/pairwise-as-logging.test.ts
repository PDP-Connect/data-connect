// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { inspect } from "node:util";
import test from "node:test";
import { PairwiseAsIdentityContextSlot } from "../server/pairwise-as-context.ts";
import { createPairwiseBindingProducer, type PairwiseBindingInstance, type PairwiseBindingSources } from "../server/pairwise-as-bindings.ts";
import { describeErrorForLog, pairwiseBindingLogHooks, writePairwiseDiagnostic } from "../server/pairwise-as-logging.ts";

const SENTINEL = "sentinel-subject-7f3a91c2";
// Upper-case and code-shaped, so a filter that only checks shape lets it through.
const CODE_SHAPED_SENTINEL = "SUBJECT_7F3A91C2";
const SQLSTATE_SHAPED_SENTINEL = "ZZ9A1";

// A storage driver error as it can arrive: the row it was working on is in the message, the cause, extra
// properties, and a code field.
function driverErrorCarryingSubject(code: string = SENTINEL): Error {
  const err = new Error(`duplicate key value violates constraint for owner_subject_id=${SENTINEL}`, {
    cause: new Error(`row (${SENTINEL}) failed`),
  });
  err.name = "error";
  Object.assign(err, { code, detail: `Key (owner_subject_id)=(${SENTINEL}) already exists.`, parameters: [SENTINEL] });
  return err;
}

function capture() {
  const records: { record: Record<string, unknown>; message: string }[] = [];
  return {
    logger: { error: (record: Record<string, unknown>, message: string) => void records.push({ record, message }) },
    records,
    everything: () => records.map((r) => `${inspect(r.record, { depth: null, showHidden: true })} ${JSON.stringify(r.record)} ${r.message}`).join("\n"),
  };
}

const instance = (id: string): PairwiseBindingInstance => ({
  connectorId: `connector-${id}`,
  connectorInstanceId: `cin_${id}`,
  ownerSubjectId: SENTINEL,
  revokedAt: null,
  status: "active",
});

function sources(overrides: Partial<PairwiseBindingSources>): PairwiseBindingSources {
  return {
    context: {} as PairwiseBindingSources["context"],
    declaredSource: async () => null,
    getInstance: async () => null,
    listInstanceOwners: async () => [{ instances: async () => [instance("a")] }],
    listOwnerInstances: async () => [instance("a")],
    ...overrides,
  };
}

test("a backfill failure on one instance logs a fixed reason and the class, and nothing the driver put in the error", async () => {
  const log = capture();
  const producer = createPairwiseBindingProducer(
    sources({
      declaredSource: async () => {
        throw driverErrorCarryingSubject(CODE_SHAPED_SENTINEL);
      },
    }),
    pairwiseBindingLogHooks(log.logger)
  );
  assert.deepEqual((await producer.backfill()).failures, 1);
  assert.deepEqual(log.records, [
    {
      message: "pairwise bindings: could not record one owner's or instance's authority; the others went on",
      record: { connectorId: "connector-a", connectorInstanceId: "cin_a", errorClass: "other", ownerOrdinal: 1 },
    },
  ]);
  assert.equal(log.everything().includes(SENTINEL), false, log.everything());
  assert.equal(log.everything().includes(CODE_SHAPED_SENTINEL), false, log.everything());
});

test("a failure to list the owners, and a failure to list one owner's instances, log the same way", async () => {
  const log = capture();
  await createPairwiseBindingProducer(
    sources({
      listInstanceOwners: async () => {
        throw driverErrorCarryingSubject(CODE_SHAPED_SENTINEL);
      },
    }),
    pairwiseBindingLogHooks(log.logger)
  ).backfill();
  await createPairwiseBindingProducer(
    sources({
      listInstanceOwners: async () => [
        {
          instances: async () => {
            throw driverErrorCarryingSubject(CODE_SHAPED_SENTINEL);
          },
        },
      ],
    }),
    pairwiseBindingLogHooks(log.logger)
  ).backfill();
  assert.equal(log.records.length, 2);
  for (const { record } of log.records) {
    assert.equal(record.errorClass, "other");
    assert.equal("err" in record, false);
  }
  assert.equal(log.everything().includes(SENTINEL), false, log.everything());
  assert.equal(log.everything().includes(CODE_SHAPED_SENTINEL), false, log.everything());
});

test("a storage error while attaching bindings logs a fixed stage and the class only", async () => {
  const log = capture();
  const context = new PairwiseAsIdentityContextSlot();
  context.ensureClientSector = async () => {
    throw driverErrorCarryingSubject(CODE_SHAPED_SENTINEL);
  };
  await createPairwiseBindingProducer(
    sources({ context }),
    pairwiseBindingLogHooks(log.logger)
  ).attach({
    active: true,
    client_id: "client-a",
    grant: { source: { id: "source-a" }, source_declaration: { version: "v1" }, streams: [{ instance_ids: ["cin_a"], name: "items" }] },
    grant_id: "grant_1",
    pdpp_token_kind: "client",
    subject_id: SENTINEL,
  });
  assert.equal(log.records.length, 1);
  assert.deepEqual(log.records[0]?.record, { errorClass: "other", failureCode: "pairwise_attach" }, "a grant id is not logged: nothing constrains it to a correlation id");
  assert.equal(log.records[0]?.message, "pairwise bindings: could not build one binding; the answer went on without it");
  assert.equal(log.everything().includes(SENTINEL), false, log.everything());
  assert.equal(log.everything().includes(CODE_SHAPED_SENTINEL), false, log.everything());
});

test("a storage error on one grant instance is logged the same way, per instance, and leaks nothing", async () => {
  const log = capture();
  const context = new PairwiseAsIdentityContextSlot();
  context.ensureClientSector = async () => undefined;
  await createPairwiseBindingProducer(
    sources({
      context,
      getInstance: async () => {
        throw driverErrorCarryingSubject(CODE_SHAPED_SENTINEL);
      },
    }),
    pairwiseBindingLogHooks(log.logger)
  ).attach({
    active: true,
    client_id: "client-a",
    grant: { source: { id: "source-a" }, source_declaration: { version: "v1" }, streams: [{ instance_ids: ["cin_a"], name: "items" }] },
    grant_id: "grant_1",
    pdpp_token_kind: "client",
    subject_id: SENTINEL,
  });
  // The failed instance is reported first, on its own; the rest of the fixture grant is too thin to be built, which is
  // reported after it and is not what this test is about.
  assert.deepEqual(log.records[0]?.record, { errorClass: "other", failureCode: "pairwise_client_authority" });
  assert.equal(log.everything().includes(SENTINEL), false, log.everything());
  assert.equal(log.everything().includes(CODE_SHAPED_SENTINEL), false, log.everything());
});

test("describeErrorForLog keeps a listed class and a listed driver code, and drops everything else", () => {
  const sqlState = Object.assign(new Error(`x ${SENTINEL}`), { code: "23505", name: "DatabaseError" });
  assert.deepEqual(describeErrorForLog(sqlState), { errorClass: "DatabaseError", errorCode: "23505" });
  for (const code of ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "SQLITE_BUSY", "SQLITE_LOCKED", "57P01", "40P01"]) {
    assert.deepEqual(describeErrorForLog(Object.assign(new Error("x"), { code })), { errorClass: "Error", errorCode: code });
  }
  for (const code of [SENTINEL, CODE_SHAPED_SENTINEL, SQLSTATE_SHAPED_SENTINEL, "SQLITE_SOMETHING_ELSE", "econnreset", ""]) {
    assert.deepEqual(describeErrorForLog(Object.assign(new Error("x"), { code })), { errorClass: "Error" }, `code ${code}`);
  }
  assert.deepEqual(describeErrorForLog(driverErrorCarryingSubject(CODE_SHAPED_SENTINEL)), { errorClass: "other" });
  class SubjectNamedError extends Error {
    override name = CODE_SHAPED_SENTINEL;
  }
  assert.deepEqual(describeErrorForLog(new SubjectNamedError("x")), { errorClass: "other" });
  assert.deepEqual(describeErrorForLog(SENTINEL), { errorClass: "other" });
  assert.deepEqual(describeErrorForLog({ code: "ECONNRESET", name: "Error" }), { errorClass: "other" }, "only a real Error is read");
});

test("a diagnostic write that throws is dropped, and one that does not is made", () => {
  let written = 0;
  writePairwiseDiagnostic(() => {
    written += 1;
  });
  assert.equal(written, 1);
  assert.doesNotThrow(() =>
    writePairwiseDiagnostic(() => {
      throw new Error("the log sink is broken");
    })
  );
});
