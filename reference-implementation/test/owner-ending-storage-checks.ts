// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { endAppAccess, seedPreRegisteredClients } from "../server/auth.ts";
import { listOwnerGrantsForEnding } from "../server/stores/owner-ending-storage.ts";
import { scopeFor } from "./helpers/scope-for.ts";

type Write = (sql: string, values: (string | null)[]) => Promise<unknown>;
const issued = "2025-01-01T00:00:00.000Z";
const later = "2025-01-02T00:00:00.000Z";

export async function checkOwnerEndingStorage(write: Write): Promise<void> {
  const ownerId = "ending-list-owner";
  const otherId = "ending-list-other";
  const clientId = "ending-list-fixture-client";
  const absentClient = "ending-list-unregistered";
  const owner = scopeFor(ownerId);
  const source = { kind: "connector", id: "https://sources.example/ending" };
  const purpose = "https://pdpp.dev/purpose/personalization";
  const retention = { max_duration: "P30D", on_expiry: "delete" };

  await seedPreRegisteredClients([
    { client_id: clientId, metadata: { client_name: "Ending fixture app", token_endpoint_auth_method: "none" } },
  ]);

  // Insert in an order different from both the issue-time and grant-ID sort keys.
  const rows = [
    { id: "ending-a-expired", subject: ownerId, client: absentClient, at: later, expires: later, consumed: false },
    { id: "ending-z-consumed", subject: ownerId, client: clientId, at: issued, expires: null, consumed: true },
    { id: "ending-c-revoked", subject: ownerId, client: clientId, at: issued, expires: null, consumed: false },
    { id: "ending-b-active", subject: ownerId, client: clientId, at: issued, expires: null, consumed: false },
    // Ended before the server kept a record of endings: it says revoked, and nothing else about it is known.
    { id: "ending-e-old-revoked", subject: ownerId, client: clientId, at: issued, expires: null, consumed: false, status: "revoked" },
    { id: "ending-d-foreign", subject: otherId, client: clientId, at: issued, expires: null, consumed: false },
  ];
  for (const row of rows) {
    const mode = row.consumed ? "single_use" : "continuous";
    await write(
      "INSERT INTO grants(grant_id,subject_id,client_id,grant_json,storage_binding_json,access_mode,status,issued_at,expires_at,consumed) " +
        `VALUES(?,?,?,?,?,?,?,?,?,${row.consumed ? "TRUE" : "FALSE"})`,
      [row.id, row.subject, row.client, JSON.stringify({
        version: "0.1.0", grant_id: row.id, subject: { id: row.subject }, client: { client_id: row.client },
        access_mode: mode, issued_at: row.at, purpose_code: purpose, purpose_description: "Personalize the app.",
        source, retention: row.client === clientId ? retention : undefined, source_declaration: { version: "1" },
        streams: [{ name: "records", instance_ids: ["fixture-ending"], fields: ["id"] }],
      }), JSON.stringify({ connector_id: "fixture-ending" }), mode, row.status ?? "active", row.at, row.expires],
    );
  }
  await endAppAccess(owner, { grantIds: ["ending-c-revoked"], packageIds: [] }, { ownerErasureSubjectId: ownerId });

  for (const [id, subject, status] of [
    ["ending-active-package", ownerId, "active"],
    ["ending-inactive-package", ownerId, "revoked"],
    ["ending-foreign-package", otherId, "active"],
  ] as const) {
    await write(
      "INSERT INTO grant_packages(package_id,subject_id,client_id,package_json,created_at,approved_at,status) VALUES(?,?,?,?,?,?,?)",
      [id, subject, clientId, "{}", issued, issued, status],
    );
  }
  for (const [packageId, grantId, status] of [
    ["ending-active-package", "ending-b-active", "active"],
    ["ending-active-package", "ending-z-consumed", "revoked"],
    ["ending-inactive-package", "ending-a-expired", "active"],
    ["ending-foreign-package", "ending-c-revoked", "active"],
  ] as const) {
    await write(
      "INSERT INTO grant_package_members(package_id,grant_id,token_id,source_json,added_at,status) VALUES(?,?,?,?,?,?)",
      [packageId, grantId, "token-" + grantId, JSON.stringify(source), issued, status],
    );
  }

  const grants = await listOwnerGrantsForEnding(owner);
  assert.deepEqual(grants.map(grant => grant.grant_id), ["ending-b-active", "ending-c-revoked", "ending-e-old-revoked", "ending-z-consumed", "ending-a-expired"]);
  assert.deepEqual((await listOwnerGrantsForEnding(scopeFor(otherId))).map(grant => grant.grant_id), ["ending-d-foreign"]);
  assert.deepEqual(grants.map(grant => [grant.grant_id, grant.package_id]), [
    ["ending-b-active", "ending-active-package"],
    ["ending-c-revoked", null],
    ["ending-e-old-revoked", null],
    ["ending-z-consumed", null],
    ["ending-a-expired", null],
  ]);
  assert.deepEqual(grants.map(grant => [grant.grant_id, grant.client_name, grant.source_id, grant.purpose_code, grant.retention]), [
    ["ending-b-active", "Ending fixture app", source.id, purpose, retention],
    ["ending-c-revoked", "Ending fixture app", source.id, purpose, retention],
    ["ending-e-old-revoked", "Ending fixture app", source.id, purpose, retention],
    ["ending-z-consumed", "Ending fixture app", source.id, purpose, retention],
    ["ending-a-expired", null, source.id, purpose, null],
  ]);
  assert.deepEqual(grants.map(grant => [grant.grant_id, grant.access_mode, grant.read_state]), [
    ["ending-b-active", "continuous", "active"],
    ["ending-c-revoked", "continuous", "revoked"],
    ["ending-e-old-revoked", "continuous", "revoked"],
    ["ending-z-consumed", "single_use", "active"],
    ["ending-a-expired", "continuous", "expired"],
  ]);
  assert.deepEqual(grants.filter(grant => grant.erasure !== null).map(grant => grant.grant_id), ["ending-c-revoked"]);
  const revoked = grants.find(grant => grant.grant_id === "ending-c-revoked");
  assert.ok(revoked?.ended_at);
  assert.ok(revoked.erasure?.instruction_id);
  assert.equal(revoked.erasure.latest_stage, "requested");
  assert.equal(grants.find(grant => grant.grant_id === "ending-a-expired")?.ended_at, later);
}
