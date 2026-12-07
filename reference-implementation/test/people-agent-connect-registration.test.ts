// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Agent-connect registration reads a pending request, then stores its registration. Both the read and the store
 * must agree that the request names nobody: a request that gains a person between the two (the owner's review
 * names one) is not registered, and a request linked to an active package names that package's owner.
 * One world per file: the Postgres test database admits one.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  initiateGrant,
  parsePendingConsentRequestUri,
  pendingRowNamesPerson,
  readPendingConsentForRegistration,
} from "../server/auth.ts";
import { getDb } from "../server/db.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { __setAgentConnectCreateBeforePersistForTest, createAgentConnectAttemptStore } from "../server/routes/as-agent-connect.ts";
import { gmailManifest, startPeopleWorld } from "./helpers/people/world.ts";

const register = (asUrl: string, requestUri: string) =>
  fetch(`${asUrl}/agent-connect`, {
    body: JSON.stringify({ request_uri: requestUri }),
    headers: { "content-type": "application/json" },
    method: "POST",
  });

const openRequest = () =>
  initiateGrant({
    authorization_details: [
      {
        access_mode: "continuous",
        purpose_code: "https://pdpp.dev/purpose/personalization",
        purpose_description: "an open request",
        source: { id: gmailManifest().source.id, kind: "connector" },
        streams: [{ fields: ["id"], name: "messages" }],
        type: "https://pdpp.dev/data-access",
      },
    ],
    client_id: "longview",
  });

const attemptsFor = async (requestUri: string): Promise<number> =>
  isPostgresStorageBackend()
    ? Number((await postgresQuery("SELECT count(*)::int AS n FROM agent_connect_attempts WHERE request_uri = $1", [requestUri])).rows[0]?.n)
    : Number((getDb().prepare("SELECT count(*) AS n FROM agent_connect_attempts WHERE request_uri = ?").get(requestUri) as { n: number }).n);

test("a request that gains a person after registration read it is not registered, and one that expires is not either", async () => {
  const world = await startPeopleWorld();
  try {
    await gainsAPersonBeforeStore(world);
    await expiresBeforeStore();
  } finally {
    await world.close();
  }
});

async function gainsAPersonBeforeStore(world: Awaited<ReturnType<typeof startPeopleWorld>>): Promise<void> {
  {
    const open = await openRequest();
    const requestUri = String(open.request_uri);
    const deviceCode = parsePendingConsentRequestUri(requestUri) as string;
    assert.deepEqual(await readPendingConsentForRegistration(deviceCode), { clientId: "longview" });
    // The route has read the request as naming nobody; before it stores the registration, the owner's review names a person.
    __setAgentConnectCreateBeforePersistForTest(async () => {
      if (isPostgresStorageBackend()) {
        await postgresQuery("UPDATE pending_consents SET subject_id = $1 WHERE device_code = $2", [world.people.A.subject, deviceCode]);
      } else {
        getDb().prepare("UPDATE pending_consents SET subject_id = ? WHERE device_code = ?").run(world.people.A.subject, deviceCode);
      }
    });
    try {
      const response = await register(world.asUrl, requestUri);
      assert.equal(response.status, 400, "registration is refused once the request names a person");
    } finally {
      __setAgentConnectCreateBeforePersistForTest(null);
    }
    assert.equal(await attemptsFor(requestUri), 0, "no registration was stored");
    assert.equal(await readPendingConsentForRegistration(deviceCode), null);
  }
}

/**
 * The route read the request before its deadline, then waited (here: the before-persist hook). The store reads the
 * clock itself once it holds the row, and the insert carries the deadline, so a request that expired meanwhile
 * gets no attempt. The control run with the deadline still ahead registers.
 */
async function expiresBeforeStore(): Promise<void> {
  const setExpiry = async (deviceCode: string, atMs: number) => {
    const iso = new Date(atMs).toISOString();
    if (isPostgresStorageBackend()) {
      await postgresQuery("UPDATE pending_consents SET expires_at = $1 WHERE device_code = $2", [iso, deviceCode]);
    } else {
      getDb().prepare("UPDATE pending_consents SET expires_at = ? WHERE device_code = ?").run(iso, deviceCode);
    }
  };
  const store = createAgentConnectAttemptStore();

  for (const [label, advance, registers] of [
    ["the deadline passes between the route's read and the store", 5_000, false],
    ["the deadline is still ahead at the store", 0, true],
  ] as const) {
    const open = await openRequest();
    const requestUri = String(open.request_uri);
    const deviceCode = parsePendingConsentRequestUri(requestUri) as string;
    let clock = Date.now();
    await setExpiry(deviceCode, clock + 1_000);
    assert.deepEqual(await readPendingConsentForRegistration(deviceCode), { clientId: "longview" }, "premise: open when the route read it");
    __setAgentConnectCreateBeforePersistForTest(() => {
      clock += advance;
    });
    try {
      const attempt = await store.create({
        approvalUrl: "https://as.example/approve",
        clientId: "longview",
        expiresAt: clock + 60_000,
        id: `attempt_${registers}`,
        now: () => clock,
        pollingCode: `poll_${registers}`,
        requestUri,
        tokenUrl: "https://as.example/token",
      });
      assert.equal(Boolean(attempt), registers, label);
    } finally {
      __setAgentConnectCreateBeforePersistForTest(null);
    }
    assert.equal(await attemptsFor(requestUri), registers ? 1 : 0, `${label}: attempt rows`);
  }
}

test("a batch linked to a package names that package's owner", () => {
  const row = (params: unknown) => ({
    approval_review_digest: null,
    approval_review_json: null,
    approval_review_revision: null,
    params_json: JSON.stringify(params),
    subject_id: null,
  });
  const entries = [{ selection: { streams: [{ name: "messages" }] } }];
  assert.equal(pendingRowNamesPerson(row({ entries, parent_package_id: null })), false);
  assert.equal(pendingRowNamesPerson(row({ entries, parent_package_id: "pkg_parent" })), true);
  assert.equal(pendingRowNamesPerson(row({ entries })), false);
});
