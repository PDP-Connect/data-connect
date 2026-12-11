// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { type ConnectStatus, connectionApps, approvedFromWait } from "./connect-status.ts";

type Registration = ConnectStatus["access"][number];

function registration(): Registration {
  return {
    client_id: "chatgpt-client",
    client_name: "ChatGPT",
    return_host: "chatgpt.com",
    returns_to_this_computer: false,
    domain_control_verified: true,
    reads_last_7_days: 0,
    sources: [
      {
        source: { kind: "connector", id: "gmail", connector_id: "gmail", connection_id: "mail" },
        kinds: ["messages"],
        in_force: true,
        first_issued_at: "2026-01-01T00:00:00Z",
        expires_at: null,
        stopped_at: null,
        stopped_reason: null,
        last_read_at: null,
        grant_ids: ["grant-1"],
        active_grant_ids: ["grant-1"],
        package_ids: [],
      },
    ],
  } as unknown as Registration;
}

function status(): ConnectStatus {
  return {
    access: [registration()],
    appId: "chatgpt",
    approvalClients: {},
    approvalNames: {},
    approvals: [],
  };
}

test("when the source inventory was not loaded, app reads are still shown", () => {
  const apps = connectionApps(status(), undefined);
  assert.deepEqual(apps.map((app) => app.state), ["reading"]);
});

test("when the inventory loaded empty after the person removed their last source, the removed read is not current", () => {
  const apps = connectionApps(status(), {});
  assert.deepEqual(apps.filter((app) => app.state === "reading"), []);
});

test("an approval completed between polls appears even when its name differs from the chosen assistant", () => {
  const access = registration();
  access.client_name = "Practice assistant";
  const apps = connectionApps({ ...status(), appId: "other", access: [access] });
  assert.equal(approvedFromWait(apps, [], [])[0]?.name, "Practice assistant");
  assert.deepEqual(approvedFromWait(apps, [], ["grant-1"]), []);
  const [reading] = apps;
  assert.ok(reading);
  assert.deepEqual(approvedFromWait([...apps, { ...reading, state: "waiting" }], [], []), []);
});
