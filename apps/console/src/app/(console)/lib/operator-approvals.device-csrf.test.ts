// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Allowing or declining a device from the console, on an install with an owner password.
 *
 * Risk: the console posted the device decision as a form with no CSRF token. With an owner password the
 * server refuses a cookie-authed form post without a token (403) before it reads the decision, so every
 * Allow or Decline of a device failed. JSON posts are the server's documented exemption for the console.
 *
 * Oracle: the console's real request builders (`approvePendingApproval`, `denyPendingApproval`) against a
 * real reference server with an owner password and a real owner session. No fetch is mocked: the server
 * sees the content type the console really sends. Afterwards the device's own token request tells whether
 * the decision was recorded.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { asRequest, installNextRequestMocks, issueSessionCookie, OWNER_PASSWORD, startReference } from "./owner-token-admission.harness.ts";

type Approvals = typeof import("./operator-approvals.ts");
type RefClient = typeof import("./ref-client.ts");

let reference: Awaited<ReturnType<typeof startReference>>;
let ownerCookie: string;
let approvePendingApproval: Approvals["approvePendingApproval"];
let denyPendingApproval: Approvals["denyPendingApproval"];
let listPendingApprovals: RefClient["listPendingApprovals"];

const CLIENT_ID = "dataconnect-console";
const seenApprovals = new Set<string>();

test.before(async () => {
  installNextRequestMocks(test, { renderCache: true });
  delete process.env.PDPP_OWNER_PASSWORD;
  // A non-literal specifier keeps the reference test fixtures out of the console's type-check program.
  const fixtures: string = "../../../../../../reference-implementation/test/fixtures/demo-clients.ts";
  const { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } = (await import(fixtures)) as { TEST_PRE_REGISTERED_PUBLIC_CLIENTS: unknown };
  reference = await startReference({ ownerAuthPassword: OWNER_PASSWORD, preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS });
  ({ approvePendingApproval, denyPendingApproval } = await import("./operator-approvals.ts"));
  ({ listPendingApprovals } = await import("./ref-client.ts"));
  ownerCookie = await issueSessionCookie(reference.asUrl, OWNER_PASSWORD);
});

test.after(async () => {
  await reference.stop();
});

/** A device asks to be connected; the person sees it in their pending list and holds the code it shows. */
async function deviceAsksToConnect(): Promise<{ approvalId: string; deviceCode: string; userCode: string }> {
  const started = await fetch(`${reference.asUrl}/oauth/device_authorization`, {
    body: JSON.stringify({ client_id: CLIENT_ID }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(started.status, 200);
  const device = (await started.json()) as { device_code: string; user_code: string };
  const pending = await asRequest(ownerCookie, () => listPendingApprovals());
  // An earlier test's request may still be waiting, so take the one not seen before.
  const fresh = pending.data.filter((approval) => approval.kind === "owner_device" && !seenApprovals.has(approval.approval_id));
  assert.equal(fresh.length, 1, "exactly this device is newly waiting");
  seenApprovals.add(fresh[0]!.approval_id);
  return { approvalId: fresh[0]!.approval_id, deviceCode: device.device_code, userCode: device.user_code };
}

async function deviceTokenRequest(deviceCode: string): Promise<{ error?: string; status: number }> {
  const response = await fetch(`${reference.asUrl}/oauth/token`, {
    body: JSON.stringify({
      client_id: CLIENT_ID,
      device_code: deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  const body = (await response.json()) as { error?: string };
  return { error: body.error, status: response.status };
}

test("allowing a device from the console is accepted by a server with an owner password, and the device gets its token", async () => {
  const { approvalId, deviceCode, userCode } = await deviceAsksToConnect();
  await asRequest(ownerCookie, () => approvePendingApproval({ approvalId, kind: "owner_device", userCode }));
  assert.equal((await deviceTokenRequest(deviceCode)).status, 200);
});

test("declining a device from the console is accepted by a server with an owner password, and the device is refused", async () => {
  const { approvalId, deviceCode } = await deviceAsksToConnect();
  await asRequest(ownerCookie, () => denyPendingApproval({ approvalId, kind: "owner_device" }));
  const refused = await deviceTokenRequest(deviceCode);
  assert.equal(refused.status, 400);
  assert.equal(refused.error, "access_denied");
});
