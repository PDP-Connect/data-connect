// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createController } from "../runtime/controller.ts";
import type { RuntimeRunConnectorResult } from "../runtime/index.ts";
import { introspect } from "../server/auth.ts";
import {
  admitOwnerRunConnection,
  createPostgresConnectorInstanceStore,
  createSqliteConnectorInstanceStore,
} from "../server/stores/connector-instance-store.ts";
import { createPeopleStore, sqlAll } from "../server/stores/people-store.ts";
import { B_PASSWORD, OWNER_PASSWORD, SIGN_IN_NAMES, type PeopleWorld, signInAs, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;
const people = createPeopleStore();

before(async () => { world = await startPeopleWorld(); });
after(async () => { await world?.close(); });

function request(path: string, cookie: string, body?: object) {
  return fetch(new URL(path, world.asUrl), {
    redirect: "manual",
    ...(body ? { body: JSON.stringify(body), method: "POST" } : {}),
    headers: {
      Accept: "application/json",
      Cookie: cookie,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
  });
}

function access(cookie: string, id: string, action: string) {
  return request(`/owner/people/${id}/access`, cookie, { action });
}

test("the last admin cannot be paused, removed or delete their own DataConnect", async () => {
  const { A } = world.people;
  const person = await people.findBySubject(A.subject);
  assert.ok(person);
  assert.equal((await access(A.sessionCookie, person.personId, "pause")).status, 409);
  assert.equal((await access(A.sessionCookie, person.personId, "remove")).status, 409);
  assert.equal((await request("/owner/people/leave", A.sessionCookie, {})).status, 409);
  assert.equal((await request("/owner/session", A.sessionCookie)).status, 204);
});

test("revoking a person's work aborts only runs admitted to that person", async () => {
  const { A, B } = world.people;
  const signals = new Map<string, AbortSignal>();
  const connectorInstanceStore = world.backend === "sqlite"
    ? createSqliteConnectorInstanceStore()
    : createPostgresConnectorInstanceStore();
  const controller = createController({
    admitRunConnection: ({ connectorId, connectorInstanceId, ownerSubjectId }) =>
      admitOwnerRunConnection({ connectorId, connectorInstanceId, connectorInstanceStore, ownerSubjectId }),
    connectorPathResolver: () => "/synthetic-connector.ts",
    runConnectorImpl: ({ runId, cancelSignal }) => {
      assert.ok(runId && cancelSignal);
      signals.set(runId, cancelSignal);
      return new Promise<RuntimeRunConnectorResult>((resolve) => {
        cancelSignal.addEventListener("abort", () => {
          resolve({ records_emitted: 0, run_id: runId, status: "cancelled" });
        }, { once: true });
      });
    },
  });
  const executables = [
    ["run_lifecycle_a", A],
    ["run_lifecycle_b", B],
  ] as const;
  try {
    for (const [runId, person] of executables) {
      await controller.runNow(person.connectorId, {
        connectorInstanceId: person.connectionId,
        ownerSubjectId: person.subject,
        ownerToken: person.ownerToken,
        runId,
      });
      assert.ok(signals.has(runId), runId);
    }
    controller.cancelRunsForPerson(B.subject);
    assert.equal(signals.get("run_lifecycle_b")?.aborted, true);
    assert.equal(signals.get("run_lifecycle_a")?.aborted, false);
  } finally {
    controller.cancelRunsForPerson(A.subject);
    controller.cancelRunsForPerson(B.subject);
    await controller.drainActiveRuns(1000);
  }
});

test("the apps of a person who loses access are refused, though a disconnected source stays readable", async () => {
  const { A, B } = world.people;
  const person = await people.findBySubject(B.subject);
  assert.ok(person);
  const store = world.backend === "sqlite"
    ? createSqliteConnectorInstanceStore()
    : createPostgresConnectorInstanceStore();
  const appOpensRecord = async () => {
    const reply = await fetch(`${world.rsUrl}/v1/streams/messages/records/${encodeURIComponent(B.recordKey)}`, {
      headers: { Authorization: `Bearer ${B.app.accessToken}` },
    });
    return reply.status;
  };
  assert.equal(await appOpensRecord(), 200, "control: the app reads while the source syncs");
  const now = new Date().toISOString();
  await store.updateStatus(B.connectionId, { revokedAt: now, status: "revoked", updatedAt: now });
  try {
    assert.equal(await appOpensRecord(), 200, "control: disconnecting the source alone ends no app's access");
    assert.equal((await access(A.sessionCookie, person.personId, "remove")).status, 204);
    assert.equal(await appOpensRecord(), 401, "without access to the server, no app reads for the person");
    assert.equal((await access(A.sessionCookie, person.personId, "restore")).status, 204);
    assert.equal(await appOpensRecord(), 401, "the app must ask again after access is given back");
  } finally {
    await store.updateStatus(B.connectionId, { revokedAt: null, status: "active", updatedAt: new Date().toISOString() });
  }
});

test("pause and bring-back restore sign-in and sources while old credentials stay ended", async () => {
  const { A, B } = world.people;
  const person = await people.findBySubject(B.subject);
  assert.ok(person);
  assert.equal((await access(A.sessionCookie, person.personId, "pause")).status, 204);
  assert.equal((await request("/owner/session", B.sessionCookie)).status, 401);
  assert.equal((await request("/owner/session", A.sessionCookie)).status, 204);
  assert.equal((await introspect(B.ownerToken)).active, false);
  assert.equal((await introspect(B.app.accessToken)).active, false);
  assert.equal((await introspect(A.ownerToken)).active, true);
  assert.equal((await access(A.sessionCookie, person.personId, "remove")).status, 204);
  assert.equal((await access(A.sessionCookie, person.personId, "restore")).status, 204);
  assert.equal((await request("/owner/session", B.sessionCookie)).status, 401);
  assert.equal((await introspect(B.ownerToken)).active, false);
  assert.equal((await introspect(B.app.accessToken)).active, false);
  const [device] = await sqlAll<{ status: string }>("SELECT status FROM device_exporters WHERE device_id = ?", [B.collector.deviceId]);
  assert.equal(device?.status, "revoked");
  const [delivery] = await sqlAll<{ status: string }>("SELECT status FROM client_event_queue WHERE event_id = ?", [B.webhook.queuedEventId]);
  assert.equal(delivery?.status, "dropped");
  const cookie = await signInAs(world.asUrl, SIGN_IN_NAMES.B, B_PASSWORD);
  const source = await request(`/_ref/connections/${B.connectionId}`, cookie);
  assert.equal(source.status, 200);
  assert.match(await source.text(), new RegExp(B.connectionId, "u"));
  const [record] = await sqlAll<{ record_key: string }>(
    "SELECT record_key FROM records WHERE connector_instance_id = ? AND record_key = ?",
    [B.connectionId, B.recordKey],
  );
  assert.equal(record?.record_key, B.recordKey);
});

test("startup accepts the adopted subject after a second admin removes the first", async () => {
  const { A, B } = world.people;
  const a = await people.findBySubject(A.subject);
  const b = await people.findBySubject(B.subject);
  assert.ok(a && b);
  const bCookie = await signInAs(world.asUrl, SIGN_IN_NAMES.B, B_PASSWORD);
  assert.equal((await request(`/owner/people/${b.personId}/role`, A.sessionCookie, { role: "admin" })).status, 204);
  assert.equal((await access(bCookie, a.personId, "remove")).status, 204);
  assert.equal((await people.adoptInstallOwner(A.subject)).personId, a.personId);
  assert.equal((await request("/owner/session", A.sessionCookie)).status, 401);
  assert.equal((await request("/owner/people", bCookie)).status, 200);
  assert.equal((await access(bCookie, a.personId, "restore")).status, 204);
});

test("simultaneous self-deletions keep one admin signed in", async () => {
  const aCookie = await signInAs(world.asUrl, SIGN_IN_NAMES.A, OWNER_PASSWORD);
  const bCookie = await signInAs(world.asUrl, SIGN_IN_NAMES.B, B_PASSWORD);
  const replies = await Promise.all([
    request("/owner/people/leave", aCookie, { pdpp_disposition: "keep" }),
    request("/owner/people/leave", bCookie, { pdpp_disposition: "keep" }),
  ]);
  assert.deepEqual(replies.map((reply) => reply.status).sort(), [204, 409]);
  const outcomes = await Promise.all([
    request("/owner/people", aCookie),
    request("/owner/people", bCookie),
  ]);
  assert.deepEqual(outcomes.map((reply) => reply.status).sort(), [200, 401]);
});
