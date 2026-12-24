// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { accessTokenIdOf } from "../lib/access-token-id.ts";

import { issueOwnerToken } from "../server/auth.ts";
import { getDb } from "../server/db.ts";
import { postgresQuery } from "../server/postgres-storage.ts";
import { readStoredTime } from "../vendor/display/src/time/read-stored-time.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

const instant = "2026-11-25T00:30:00.000Z";
const timeValues = [
  ["2026-11-25 00:30:00", "2026-11-25T00:30:00Z"],
  [instant, instant],
  ["2026-11-24T16:30:00-08:00", "2026-11-24T16:30:00-08:00"],
] as const;

let world: PeopleWorld;
before(async () => { world = await startPeopleWorld(); });
after(async () => { await world?.close(); });

test("tokens.created_at leaves the client-token and owner-session APIs as the same instant", async () => {
  const owner = world.people.A;
  const headers = { Cookie: owner.sessionCookie };
  const registration = await fetch(`${world.asUrl}/oauth/register`, {
    body: JSON.stringify({
      client_name: "Timestamp test app",
      grant_types: ["authorization_code"],
      redirect_uris: ["http://127.0.0.1/callback"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
    headers: { ...headers, "Content-Type": "application/json" },
    method: "POST",
  });
  const { client_id: clientId } = await registration.json() as { client_id: string };
  assert.equal(registration.status, 201);
  const token = await issueOwnerToken(owner.subject, { clientId });
  const freshRow = world.backend === "postgres"
    ? (await postgresQuery<{ created_at: string }>("SELECT created_at FROM tokens WHERE token_id = $1", [accessTokenIdOf(token)])).rows[0]
    : getDb().prepare("SELECT created_at FROM tokens WHERE token_id = ?").get<{ created_at: string }>(accessTokenIdOf(token));
  assert.equal(readStoredTime(freshRow?.created_at).kind, "instant", "the issuing writer stores a zoned timestamp");
  const url = `${world.asUrl}/_ref/clients/${encodeURIComponent(clientId)}/tokens?owner=true`;

  for (const [stamp, expected] of timeValues) {
    if (world.backend === "postgres") {
      await postgresQuery("UPDATE tokens SET created_at = $1 WHERE token_id = $2", [stamp, accessTokenIdOf(token)]);
    } else {
      getDb().prepare("UPDATE tokens SET created_at = ? WHERE token_id = ?").run(stamp, accessTokenIdOf(token));
    }

    const foreignTokens = await fetch(url, {
      headers: { Cookie: world.people.B.sessionCookie },
    });
    assert.equal(foreignTokens.status, 404);
    await foreignTokens.json();
    const tokens = await fetch(url, { headers });
    assert.equal(tokens.status, 200);
    const tokenRows = (await tokens.json() as { data: { created_at: string }[] }).data;
    assert.deepEqual(tokenRows.map((row) => row.created_at), [expected]);
    const sessions = await fetch(`${world.asUrl}/owner/sessions`, { headers });
    assert.equal(sessions.status, 200);
    const bearers = (await sessions.json() as { bearers: { createdAt?: string; created_at: string }[] }).bearers;
    assert.ok(bearers.some((row) => (row.createdAt ?? row.created_at) === expected));
  }
});

for (const table of ["connector_state", "grant_connector_state"] as const) {
  test(`${table}.updated_at leaves the state API as the same instant`, async () => {
    const owner = world.people.A;
    const query = new URLSearchParams({ connector_instance_id: owner.connectionId });
    if (table === "grant_connector_state") query.set("grant_id", owner.app.grantId);
    const url = `${world.rsUrl}/v1/state/${encodeURIComponent(owner.connectorId)}?${query}`;
    const headers = { Authorization: `Bearer ${owner.ownerToken}`, "Content-Type": "application/json" };
    const create = await fetch(url, { body: JSON.stringify({ state: { messages: { cursor: 1 } } }), headers, method: "PUT" });
    assert.equal(create.status, 200, await create.text());
    for (const [stamp] of timeValues) {
      if (world.backend === "postgres") {
        await postgresQuery(`UPDATE ${table} SET updated_at = $1 WHERE connector_instance_id = $2`, [
          stamp, owner.connectionId,
        ]);
      } else {
        getDb().prepare(`UPDATE ${table} SET updated_at = ? WHERE connector_instance_id = ?`).run(stamp, owner.connectionId);
      }
      const response = await fetch(url, { headers });
      assert.equal(response.status, 200);
      const body = await response.json() as { updated_at: string };
      assert.deepEqual(readStoredTime(body.updated_at), readStoredTime(instant));
    }
  });
}

test("connector_detail_gaps.updated_at reaches device diagnostics as the same instant", async () => {
  const owner = world.people.A;
  const device = owner.collector;
  const instance = new URLSearchParams({ connector_instance_id: device.connectorInstanceId });
  const listingUrl = `${world.asUrl}/_ref/device-exporters/source-instances?${instance}`;
  const headers = {
    Authorization: `Bearer ${device.deviceToken}`,
    "Content-Type": "application/json",
    "X-PDPP-Collector-Protocol": device.protocolVersion,
  };
  const gapUrl = `${world.asUrl}/_ref/device-exporters/${device.deviceId}/source-instances/${device.sourceInstanceId}/local-collector-gaps`;
  const result = await fetch(gapUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      connector_id: "codex",
      first_seen_at: instant,
      next_attempt_backoff_ms: 0,
      reason: "policy_budget",
      retryable: true,
      source_instance_id: device.sourceInstanceId,
    }),
  });
  const created = await result.json() as { gap_id: string; updated_at: string };
  assert.equal(result.status, 201, JSON.stringify(created));
  assert.equal(readStoredTime(created.updated_at).kind, "instant");
  for (const [stamp] of timeValues) {
    if (world.backend === "postgres") {
      await postgresQuery("UPDATE connector_detail_gaps SET updated_at = $1 WHERE gap_id = $2", [stamp, created.gap_id]);
    } else {
      getDb().prepare("UPDATE connector_detail_gaps SET updated_at = ? WHERE gap_id = ?").run(stamp, created.gap_id);
    }
    const options = { headers: { Cookie: owner.sessionCookie } };
    const [listing, diagnostics] = await Promise.all([
      fetch(listingUrl, options),
      fetch(`${world.asUrl}/_ref/device-exporters/diagnostics`, options),
    ]);
    assert.equal(listing.status, 200);
    assert.equal(diagnostics.status, 200);
    type Source = { source_instance_id: string; local_collector_gaps: { last_updated_at: string } };
    const sources = await listing.json() as { data: Source[] };
    const devices = await diagnostics.json() as { data: { source_instances: Source[] }[] };
    const fromList = sources.data.find((source) => source.source_instance_id === device.sourceInstanceId);
    const fromDiagnostics = devices.data.flatMap((row) => row.source_instances)
      .find((source) => source.source_instance_id === device.sourceInstanceId);
    assert.ok(fromList && fromDiagnostics);
    const reported = fromList.local_collector_gaps.last_updated_at;
    assert.deepEqual(readStoredTime(reported), readStoredTime(instant));
    assert.equal(fromDiagnostics.local_collector_gaps.last_updated_at, reported);
  }
});
