// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * With two people on one install, a pending device authorization or consent
 * request that names one person is invisible to the other: not shown, not
 * approvable, not listed. A device authorization is not deniable either; a
 * consent request is not once its person has reviewed it. A forged scope is refused.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  approveOwnerDeviceAuthorization,
  canReadPendingConsent,
  denyGrant,
  denyOwnerDeviceAuthorization,
  getOwnerDeviceAuthorizationByUserCode,
  getPendingConsent,
  getPersonalPendingConsent,
  initiateOwnerDeviceAuthorization,
} from "../server/auth.ts";
import { getConsentRequestOutcome, getPendingApprovalDetail, listPendingApprovals } from "../server/ref-control.ts";
import { scopeFor } from "./helpers/scope-for.ts";
import { startPeopleWorld } from "./helpers/people/world.ts";
import { getDb } from "../server/db.ts";

test("a device authorization or consent request for one person is invisible and undecidable to the other", async () => {
  const world = await startPeopleWorld();
  try {
    const A = scopeFor(world.people.A.subject);
    const B = scopeFor(world.people.B.subject);
    const started = await initiateOwnerDeviceAuthorization("pdpp_cli", { subjectId: world.people.A.subject });
    const userCode = String(started.user_code);

    assert.equal(await getOwnerDeviceAuthorizationByUserCode(userCode, B), null, "B is shown A's code");
    assert.ok(await getOwnerDeviceAuthorizationByUserCode(userCode, A), "A is shown their own code");
    await assert.rejects(approveOwnerDeviceAuthorization(userCode, B), /Unknown user code/);
    await assert.rejects(denyOwnerDeviceAuthorization(userCode, B), /Unknown user code/);
    assert.ok(await getOwnerDeviceAuthorizationByUserCode(userCode, A), "B's refused decisions left A's code pending");

    const { deviceCode } = world.people.A.pendingConsent;
    const both = { allowUnbound: "single-person" as const };

    assert.equal(await canReadPendingConsent(deviceCode, B, both), false);
    assert.equal(await getPersonalPendingConsent({ deviceCode }, B, both), null);
    assert.equal(await getPendingConsent(deviceCode, { personalScope: { allowUnbound: true, scope: B } }), null);
    assert.equal(await canReadPendingConsent(deviceCode, A, both), true);

    const approvalId = (await getPersonalPendingConsent({ deviceCode }, A, both))?.approval_id;
    assert.ok(approvalId);
    assert.equal(await getPendingApprovalDetail(approvalId, B, both.allowUnbound), null);
    assert.equal(await getConsentRequestOutcome(approvalId, B, both.allowUnbound), null);
    const listedForB = await listPendingApprovals(B, both.allowUnbound);
    assert.equal(listedForB.some((approval) => approval.approval_id === approvalId), false, "B's list shows A's request");
    // A can open their own link, but an unreviewed named request is not a waiting item.
    const listedForA = await listPendingApprovals(A, both.allowUnbound);
    assert.equal(listedForA.some((approval) => approval.approval_id === approvalId), false);
    assert.equal(await getPendingApprovalDetail(approvalId, A, both.allowUnbound), null);

    assert.ok(await getPendingConsent(deviceCode, { finalizeReview: true, personalScope: { allowUnbound: true, scope: A }, subjectId: A.personId }));
    assert.equal(await denyGrant(deviceCode, { scope: B }), false, "B denied the request A reviewed");
    // Many open requests of other people neither break this person's list nor push anything out of it.
    const waiting = (await listPendingApprovals(A, both.allowUnbound)).map((approval) => approval.approval_id);
    assert.ok(waiting.includes(approvalId), "A's reviewed request waits for A");
    assert.equal(waiting.length, 2, "beside the device sign-in A started");
    const later = new Date(Date.now() + 60_000).toISOString();
    const consent = getDb().prepare(
      "INSERT INTO pending_consents(device_code, user_code, params_json, status, subject_id, created_at, expires_at, approval_id) VALUES(?, ?, ?, 'pending', ?, ?, ?, ?)"
    );
    const device = getDb().prepare(
      "INSERT INTO owner_device_auth(device_code, user_code, client_id, status, subject_id, created_at, expires_at, approval_id) VALUES(?, ?, 'pdpp_cli', 'pending', ?, ?, ?, ?)"
    );
    for (let i = 0; i < 300; i += 1) {
      consent.run(`flood-c-${i}`, `FC-${i}`, "{}", i % 2 ? B.personId : null, later, later, `flood_c_${i}`);
      device.run(`flood-d-${i}`, `FD-${i}`, i % 2 ? B.personId : null, later, later, `flood_d_${i}`);
    }
    const flooded = (await listPendingApprovals(A, both.allowUnbound)).map((approval) => approval.approval_id);
    assert.deepEqual(flooded, waiting);
  } finally {
    await world.close();
  }
});

test("a device or consent read refuses a scope that was not minted", async () => {
  const forged = { kind: "person", personId: "x", source: "owner_session" } as never;
  await assert.rejects(async () => getOwnerDeviceAuthorizationByUserCode("ABC", forged), /person scope is required/);
  await assert.rejects(approveOwnerDeviceAuthorization("ABC", forged), /person scope is required/);
  await assert.rejects(denyOwnerDeviceAuthorization("ABC", forged), /person scope is required/);
  await assert.rejects(canReadPendingConsent("dc", forged, { allowUnbound: true }), /person scope is required/);
  await assert.rejects(denyGrant("dc", { scope: forged }), /person scope is required/);
});
