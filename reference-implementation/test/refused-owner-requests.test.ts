// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Refused requests are recorded under the right owner: the event of a request that was refused is not filed
 * under a connection the asking person does not have. Every route that acts on one connection and writes an
 * event for a refusal is here, over the real server with two people on it. SQLite, and PostgreSQL when
 * PDPP_TEST_POSTGRES_URL names a dedicated server.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { sqlAll } from "../server/stores/people-store.ts";
import { type ActorResponse, actAs, credentialActor, personActor, sendActorRequest } from "./helpers/people/actors.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;
before(async () => { world = await startPeopleWorld(); });
after(async () => { await world.close(); });

interface Shape { body?: Record<string, unknown>; method: string; path: (id: string) => string }

/** What an owner's own agent can ask of one connection. */
const AGENT_ROUTES: Record<string, Shape> = {
  delete: { method: "DELETE", path: (id) => `/v1/owner/connections/${id}` },
  "delete schedule": { method: "DELETE", path: (id) => `/v1/owner/connections/${id}/schedule` },
  diagnostics: { method: "GET", path: (id) => `/v1/owner/connections/${id}/diagnostics` },
  pause: { method: "POST", path: (id) => `/v1/owner/connections/${id}/pause` },
  "pause schedule": { method: "POST", path: (id) => `/v1/owner/connections/${id}/schedule/pause` },
  reactivate: { method: "POST", path: (id) => `/v1/owner/connections/${id}/reactivate` },
  rename: { body: { display_name: "Mine" }, method: "PATCH", path: (id) => `/v1/owner/connections/${id}` },
  "rename without a name": { body: {}, method: "PATCH", path: (id) => `/v1/owner/connections/${id}` },
  resume: { method: "POST", path: (id) => `/v1/owner/connections/${id}/resume` },
  "resume schedule": { method: "POST", path: (id) => `/v1/owner/connections/${id}/schedule/resume` },
  revoke: { method: "POST", path: (id) => `/v1/owner/connections/${id}/revoke` },
  run: { method: "POST", path: (id) => `/v1/owner/connections/${id}/run` },
};

/** What the signed-in page can ask of one connection. */
const PAGE_ROUTES: Record<string, Shape> = {
  "acknowledge loss": { body: {}, method: "POST", path: (id) => `/_ref/connections/${id}/acknowledge-loss` },
  "coverage horizon": { body: {}, method: "POST", path: (id) => `/_ref/connections/${id}/coverage-horizon` },
  delete: { method: "DELETE", path: (id) => `/_ref/connections/${id}` },
  pause: { method: "POST", path: (id) => `/_ref/connections/${id}/pause` },
  reactivate: { method: "POST", path: (id) => `/_ref/connections/${id}/reactivate` },
  resume: { method: "POST", path: (id) => `/_ref/connections/${id}/resume` },
  revoke: { method: "POST", path: (id) => `/_ref/connections/${id}/revoke` },
  run: { method: "POST", path: (id) => `/_ref/connections/${id}/run` },
  "save a sign-in": {
    body: { credential_kind: "personal_access_token", secret: "invented" },
    method: "POST",
    path: (id) => `/_ref/connections/${id}/static-secret-credential`,
  },
  "save a sign-in without one": { body: {}, method: "POST", path: (id) => `/_ref/connections/${id}/static-secret-credential` },
};

interface StoredEvent { connector_instance_id: string | null; data_json: unknown; object_id: string; status: string; subject_id: string | null }

/** The one event this answer wrote. */
async function eventOf(response: ActorResponse): Promise<StoredEvent> {
  const requestId = response.headers.get("Request-Id");
  assert.ok(requestId, "an answer names its request");
  const read = () => sqlAll<StoredEvent>("SELECT * FROM spine_events WHERE request_id = ? AND object_type = 'connection'", [requestId]);
  // One route answers before it writes its event.
  const end = Date.now() + 5000;
  let events = await read();
  while (events.length === 0 && Date.now() < end) {
    await delay(20);
    events = await read();
  }
  assert.equal(events.length, 1, `one event: ${response.status} ${response.text}`);
  return events[0] as StoredEvent;
}
const connectionIn = (event: StoredEvent) =>
  ((typeof event.data_json === "string" ? JSON.parse(event.data_json) : event.data_json) as { connection_id: string | null }).connection_id;

async function assertFiledUnderNoConnection(response: ActorResponse, asked: string, subject: string | null): Promise<void> {
  const event = await eventOf(response);
  assert.equal(event.status, "failed");
  assert.equal(event.connector_instance_id, null, "the event is under no connection");
  assert.equal(connectionIn(event), null);
  assert.equal(event.object_id, asked, "the event still says what was asked for");
  assert.equal(event.subject_id, subject);
}

for (const [name, route] of Object.entries(AGENT_ROUTES)) {
  test(`agent, ${name}: a refused request is recorded under the person who asked`, async () => {
    const { A, B } = world.people;
    const agent = actAs(world, credentialActor("B", B.subject, "owner_token"));
    for (const asked of [A.connectionId, "cin_nobody_has"]) {
      const response = await agent.rs(route.path(asked), route);
      assert.ok(response.status === 404 || (name === "rename without a name" && response.status === 400), response.text);
      await assertFiledUnderNoConnection(response, asked, B.subject);
    }
  });

  test(`agent, ${name}: a request with an app's token is refused and recorded under no connection`, async () => {
    const { A, B } = world.people;
    const response = await sendActorRequest(world.rsUrl, route.path(A.connectionId), { Authorization: `Bearer ${B.app.accessToken}` }, route);
    assert.equal(response.status, 403, response.text);
    await assertFiledUnderNoConnection(response, A.connectionId, B.subject);
  });
}

for (const [name, route] of Object.entries(PAGE_ROUTES)) {
  test(`page, ${name}: a refused request is recorded under the person who asked`, async () => {
    const { A, B } = world.people;
    const page = actAs(world, personActor(world, "B"));
    for (const asked of [A.connectionId, "cin_nobody_has"]) {
      const response = await page.as(route.path(asked), route);
      assert.equal(response.status, name === "save a sign-in without one" ? 400 : 404, response.text);
      await assertFiledUnderNoConnection(response, asked, B.subject);
    }
  });
}

/** The events of one upload: what was asked, and how it ended. */
async function uploadEvents(response: ActorResponse): Promise<StoredEvent[]> {
  const requestId = response.headers.get("Request-Id");
  assert.ok(requestId, "an answer names its request");
  const events = await sqlAll<StoredEvent>("SELECT * FROM spine_events WHERE request_id = ? AND object_type = 'mutation_request'", [requestId]);
  assert.equal(events.length, 2, `two events: ${response.status} ${response.text}`);
  return events;
}
const upload = (connection: string, connector: string | null, run = "run_somebody") => {
  const query = new URLSearchParams({ connector_instance_id: connection, run_id: run, ...(connector ? { connector_id: connector } : {}) });
  return { init: { body: {}, method: "POST" }, path: `/v1/ingest/items?${query}` };
};

test("agent, upload: a refused upload is recorded under the person who asked", async () => {
  const { A, B } = world.people;
  const agent = actAs(world, credentialActor("B", B.subject, "owner_token"));
  const [connection] = await sqlAll<{ connector_id: string }>("SELECT connector_id FROM connector_instances WHERE connector_instance_id = ?", [A.connectionId]);
  assert.ok(connection);
  for (const asked of [A.connectionId, "cin_nobody_has"]) {
    for (const connector of [connection.connector_id, null]) {
      const { init, path } = upload(asked, connector);
      const response = await agent.rs(path, init);
      assert.ok(response.status >= 400 && response.status < 500, response.text);
      for (const event of await uploadEvents(response)) {
        assert.equal(event.connector_instance_id, null, "the event is under no connection");
        assert.equal(event.subject_id, B.subject);
        assert.ok(!JSON.stringify(event.data_json).includes("connector_instance_id"));
      }
    }
  }
});

test("agent, upload: a refused upload adds no connection", async () => {
  const { A, B } = world.people;
  const agent = actAs(world, credentialActor("B", B.subject, "owner_token"));
  const count = async () => (await sqlAll<{ n: number | string }>("SELECT count(*) AS n FROM connector_instances", []))[0]?.n;
  const [source] = await sqlAll<{ connector_id: string }>("SELECT connector_id FROM connector_instances WHERE connector_instance_id = ?", [A.connectionId]);
  assert.ok(source);
  // A type that B has no connection of: the id of the type also stands for its default connection.
  await sqlAll("INSERT INTO connectors(connector_id, manifest, created_at) SELECT 'nobody-has-it', manifest, created_at FROM connectors WHERE connector_id = ? RETURNING connector_id", [source.connector_id]);
  const before = await count();
  const { init, path } = upload("nobody-has-it", "nobody-has-it");
  const response = await agent.rs(path.replace("/items?", "/no_such_stream?"), init);
  assert.ok(response.status >= 400 && response.status < 500, response.text);
  assert.equal(await count(), before);
});

test("agent, upload: an upload to the person's own connection stays recorded under it", async () => {
  const { A } = world.people;
  const agent = actAs(world, credentialActor("A", A.subject, "owner_token"));
  const [connection] = await sqlAll<{ connector_id: string }>("SELECT connector_id FROM connector_instances WHERE connector_instance_id = ?", [A.connectionId]);
  assert.ok(connection);
  const { init, path } = upload(A.connectionId, connection.connector_id);
  for (const event of await uploadEvents(await agent.rs(path, init))) {
    assert.equal(event.connector_instance_id, A.connectionId);
  }
});

test("a request about the person's own connection stays recorded under that connection", async () => {
  const { A } = world.people;
  const agent = actAs(world, credentialActor("A", A.subject, "owner_token"));
  const paused = await agent.rs(`/v1/owner/connections/${A.connectionId}/pause`, { method: "POST" });
  assert.equal(paused.status, 200, paused.text);
  assert.equal((await eventOf(paused)).connector_instance_id, A.connectionId);
  const resumed = await agent.rs(`/v1/owner/connections/${A.connectionId}/resume`, { method: "POST" });
  assert.equal(resumed.status, 200, resumed.text);
  assert.equal((await eventOf(resumed)).connector_instance_id, A.connectionId);
  // Refused after the connection was found to be this person's: it belongs in the history of that connection.
  const page = actAs(world, personActor(world, "A"));
  const incomplete = await page.as(`/_ref/connections/${A.connectionId}/coverage-horizon`, { body: {}, method: "POST" });
  assert.equal(incomplete.status, 400, incomplete.text);
  const event = await eventOf(incomplete);
  assert.equal(event.status, "failed");
  assert.equal(event.connector_instance_id, A.connectionId);
});
