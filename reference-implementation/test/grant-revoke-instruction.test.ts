// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { revokeGrant } from "../server/auth.ts";
import { getDb } from "../server/db.ts";
import { executeAsGrantRevoke } from "../operations/as-grant-revoke/index.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { readOwnerGrantLifecycles } from "../server/stores/grant-lifecycle-storage.ts";
import { forPostgres } from "../server/stores/people-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";
import { scopeFor } from "./helpers/scope-for.ts";

const owner = "fixture-owner";
const grantId = "fixture-grant";
const requestId = "fixture-request";

async function seed() {
  const sql = "INSERT INTO grants(grant_id, subject_id, client_id, grant_json, access_mode, issued_at) VALUES (?, ?, 'fixture-app', '{}', 'continuous', '2026-01-01')";
  if (isPostgresStorageBackend()) await postgresQuery(forPostgres(sql), [grantId, owner]);
  else getDb().prepare(sql).run(grantId, owner);
}

const read = async (id: string, subject: string) =>
  (await readOwnerGrantLifecycles([id], scopeFor(subject))).get(id);

eachBackend("owner delete returns the saved instruction, unchanged on replay", async () => {
  await seed();
  const post = () => executeAsGrantRevoke({ grantId, requestId, endedBy: "owner", ownerErasureSubjectId: owner }, {
    revokeGrant,
    readCommittedInstruction: async (id) => {
      const stored = await read(id, owner);
      assert.equal(stored?.read_state, "revoked");
      const erasure = stored?.erasure;
      assert.ok(erasure);
      return { instruction_id: erasure.instruction_id, accepted_at: erasure.requested_at, effective_at: erasure.effective_at };
    },
  });
  const first = (await post()).envelope;
  assert.ok(first.instruction);
  assert.deepEqual((await post()).envelope, first);
});

eachBackend("an owner who lets the app keep the data has that answer saved with the ending", async () => {
  await seed();
  await executeAsGrantRevoke({ grantId, requestId, endedBy: "owner", ownerKeeps: true }, { revokeGrant });
  const stored = await read(grantId, owner);
  assert.deepEqual([stored?.read_state, stored?.disposition, stored?.erasure], ["revoked", "keep", null]);
});

for (const endedBy of ["owner", "client"] as const) {
  eachBackend(`${endedBy} revoke without deletion retains the original envelope`, async () => {
    await seed();
    let reads = 0;
    const result = await executeAsGrantRevoke({ grantId, requestId, endedBy }, {
      revokeGrant,
      readCommittedInstruction: async () => { reads += 1; return undefined; },
    });
    assert.deepEqual(result.envelope, { revoked: true });
    assert.equal(reads, 0);
    assert.equal((await read(grantId, owner))?.read_state, "revoked");
    assert.equal((await read(grantId, owner))?.erasure, null);
    assert.equal((await read(grantId, owner))?.disposition, null, "nobody gave an answer, so none is recorded");
  });
}

eachBackend("a failed post-commit instruction read leaves owner delete successful", async () => {
  await seed();
  let reads = 0;
  const result = await executeAsGrantRevoke({ grantId, requestId, endedBy: "owner", ownerErasureSubjectId: owner }, {
    revokeGrant,
    readCommittedInstruction: async () => {
      reads += 1;
      throw new Error("synthetic receipt-read failure");
    },
  });
  assert.deepEqual(result.envelope, { revoked: true });
  assert.equal(reads, 1);
  const stored = await read(grantId, owner);
  assert.equal(stored?.read_state, "revoked");
  assert.ok(stored?.erasure);
});
