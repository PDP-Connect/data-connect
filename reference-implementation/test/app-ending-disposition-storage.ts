// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { endAppAccess, revokeCimdClientAccessForSecurityMetadataChange, revokeGrantPackage } from "../server/auth.ts";
import { readOwnerGrantLifecycles } from "../server/stores/grant-lifecycle-storage.ts";
import { scopeFor } from "./helpers/scope-for.ts";

const at = "2025-01-01T00:00:00.000Z";
type Write = (sql: string, values: (string | null)[]) => Promise<unknown>;

const fixtureSource = { kind: "connector", id: "https://sources.example/mail" };

async function addGrant(write: Write, id: string, subject: string, client: string) {
  await write(
    "INSERT INTO grants(grant_id,subject_id,client_id,grant_json,storage_binding_json,access_mode,status,issued_at) VALUES(?,?,?,?,?,'continuous','active',?)",
    [id, subject, client, JSON.stringify({
      version: "0.1.0", grant_id: id, subject: { id: subject }, client: { client_id: client },
      access_mode: "continuous", issued_at: at, purpose_code: "https://pdpp.dev/purpose/personal_ai_assistant",
      purpose_description: "Use this data for personal ai assistant.",
      source: fixtureSource, source_declaration: { version: "1" },
      streams: [{ name: "messages", instance_ids: ["fixture-mail"], fields: ["id"] }],
    }), JSON.stringify({ connector_id: "mail" }), at]
  );
}

async function addPackage(write: Write, packageId: string, grantIds: readonly string[], subject: string, client: string) {
  await write("INSERT INTO grant_packages(package_id,subject_id,client_id,package_json,created_at,approved_at) VALUES(?,?,?,?,?,?)",
    [packageId, subject, client, "{}", at, at]);
  for (const id of grantIds) {
    // Package revocation finds its members through their tokens.
    await write("INSERT INTO tokens(token_id,grant_id,package_id,subject_id,client_id,token_kind) VALUES(?,?,?,?,?,'client')",
      ["fixture-member-" + id, id, packageId, subject, client]);
    await write("INSERT INTO grant_package_members(package_id,grant_id,token_id,source_json,added_at) VALUES(?,?,?,?,?)",
      [packageId, id, "fixture-member-" + id, JSON.stringify(fixtureSource), at]);
  }
}

/** This server's own endings keep why; an ending recorded before the reason was kept stays without one. */
export async function checkServerEndingReasons(write: Write) {
  const subject = "fixture-server-ending";
  const owner = scopeFor(subject);
  const changed = "fixture-changed-client";
  const unfinished = "fixture-unfinished-client";
  await addGrant(write, "changed-single", subject, changed);
  await addGrant(write, "changed-packaged", subject, changed);
  await addPackage(write, "changed-package", ["changed-packaged"], subject, changed);
  await revokeCimdClientAccessForSecurityMetadataChange({ clientId: changed });
  await addGrant(write, "unfinished", subject, unfinished);
  await addPackage(write, "unfinished-package", ["unfinished"], subject, unfinished);
  await revokeGrantPackage("unfinished-package", { endedBy: "server", endedReason: "approval_not_completed" });
  await write(
    "INSERT INTO pdpp_lifecycle_grants(grant_id,subject_id,client_id,ending,ended_at,ended_by) VALUES('earlier',?,?,'revoked',?,'server')",
    [subject, changed, at]
  );
  const read = await readOwnerGrantLifecycles(["changed-single", "changed-packaged", "unfinished", "earlier"], owner);
  assert.deepEqual(Object.fromEntries([...read].map(([id, value]) => [id, [value.ended_by, value.ended_reason]])), {
    "changed-single": ["server", "client_security_changed"],
    "changed-packaged": ["server", "client_security_changed"],
    unfinished: ["server", "approval_not_completed"],
    earlier: ["server", null],
  });
}

/** Synthetic backend fixture; no caller credentials or network reads. */
export async function checkEndingDisposition(write: Write, disposition: "keep" | "delete") {
  const subject = "fixture-ending-" + disposition;
  const owner = scopeFor(subject);
  const client = "fixture-client-" + disposition;
  const packageId = "fixture-package-" + disposition;
  const ids = ["single-a", "single-b", "package-a", "package-b"].map(name => subject + "-" + name);
  for (const id of ids) await addGrant(write, id, subject, client);
  await addPackage(write, packageId, ids.slice(2), subject, client);
  const before = await readOwnerGrantLifecycles(ids, owner);
  assert.equal(before.size, 4);
  assert.ok([...before.values()].every(value => value.read_state === "active" && value.erasure === null));
  const scope = { grantIds: ids, packageIds: [packageId] };
  const context = { endedBy: "client" as const, ...(disposition === "delete" && { ownerErasureSubjectId: subject }) };
  const ended = await endAppAccess(owner, scope, context);
  assert.deepEqual([...ended.ended_grant_ids].sort(), [...ids].sort());
  const after = await readOwnerGrantLifecycles(ids, owner);
  assert.equal(after.size, 4);
  assert.ok([...after.values()].every(value => value.read_state === "revoked" && value.ended_by === "client"));
  const instructionIds = ids.map(id => after.get(id)?.erasure?.instruction_id ?? null);
  if (disposition === "delete") {
    assert.ok(instructionIds.every(id => typeof id === "string" && id.length > 0));
    assert.equal(new Set(instructionIds).size, 4);
  } else {
    assert.ok(instructionIds.every(id => id === null));
  }
  await endAppAccess(owner, scope, { ...context, endedBy: "owner" });
  const repeated = await readOwnerGrantLifecycles(ids, owner);
  assert.deepEqual(ids.map(id => repeated.get(id)?.erasure?.instruction_id ?? null), instructionIds);
  assert.ok([...repeated.values()].every(value => value.ended_by === "client"), "a later removal does not change who ended it");
  assert.equal((await readOwnerGrantLifecycles(ids, scopeFor("another-fixture-person"))).size, 0);
  if (disposition === "keep") {
    // The owner can still ask for deletion later, and for one permission only.
    const [chosen] = ids;
    await endAppAccess(owner, { grantIds: ids, packageIds: [] }, { ownerErasureGrantIds: ids.slice(0, 1), ownerErasureSubjectId: subject });
    const later = await readOwnerGrantLifecycles(ids, owner);
    assert.deepEqual(ids.filter(id => later.get(id)?.erasure), [chosen]);
  }
}
