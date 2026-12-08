// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { introspect } from "../server/auth.ts";
import { createDeliveryWorker } from "../server/client-event-delivery-worker.ts";
import { getDefaultClientEventSubscriptionStore } from "../server/stores/client-event-subscription-store.ts";
import {
  admitOwnerRunConnection,
  createPostgresConnectorInstanceStore,
  createSqliteConnectorInstanceStore,
} from "../server/stores/connector-instance-store.ts";
import { changePersonAccess, createPeopleStore, sqlAll } from "../server/stores/people-store.ts";
import { peopleTest, registerCompletenessCheck } from "./helpers/people/known-red.ts";
import { actAs, credentialActor, personActor } from "./helpers/people/actors.ts";
import { type PeopleWorld, type Person, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;

before(async () => { world = await startPeopleWorld(); });
after(async () => { await world?.close(); });

async function removedBetweenAdmissionAndDispatch(body: () => Promise<void>) {
  const subject = world.people.B.subject;
  await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? RETURNING subject_id", [1, subject]);
  try {
    await body();
  } finally {
    await sqlAll("UPDATE people SET removed_at = NULL WHERE subject_id = ? RETURNING subject_id", [subject]);
  }
}

test("a removed person's existing session stops while the other session still works", async () => {
  const a = actAs(world, personActor(world, "A"));
  const b = actAs(world, personActor(world, "B"));
  assert.equal((await b.as("/owner/session")).status, 204);
  await removedBetweenAdmissionAndDispatch(async () => {
    assert.equal((await b.as("/owner/session")).status, 401);
    assert.equal((await a.as("/owner/session")).status, 204);
  });
});

for (const credential of ["ownerToken", "app"] as const) {
  test(`a removed person's ${credential} is refused at introspection`, async () => {
    const token = (person: Person) => credential === "app" ? person.app.accessToken : person.ownerToken;
    const { A, B } = world.people;
    assert.equal((await introspect(token(B))).active, true);
    await removedBetweenAdmissionAndDispatch(async () => {
      assert.equal((await introspect(token(B))).active, false);
      assert.equal((await introspect(token(A))).active, true);
    });
  });
}

test("a removed person's collector cannot write another checkpoint", async () => {
  async function write(person: Person, cursor: string) {
    const client = actAs(world, credentialActor(person.id, person.subject, "collector"));
    const { deviceId, sourceInstanceId } = person.collector;
    return await client.as(`/_ref/device-exporters/${deviceId}/source-instances/${sourceInstanceId}/state`, {
      method: "PUT",
      body: { state: { messages: { cursor } } },
    });
  }
  const { A, B } = world.people;
  assert.equal((await write(B, "before-removal-B")).status, 200);
  await removedBetweenAdmissionAndDispatch(async () => {
    assert.equal((await write(B, "after-removal-B")).status, 401);
    assert.equal((await write(A, "still-active-A")).status, 200);
  });
  const rows = await sqlAll<{ state_json: unknown }>(
    "SELECT state_json FROM connector_state WHERE connector_instance_id = ?",
    [B.collector.connectorInstanceId],
  );
  assert.match(JSON.stringify(rows), /before-removal-B/u);
  assert.doesNotMatch(JSON.stringify(rows), /after-removal-B/u);
});

test("a queued delivery is refused if its owner is removed after the queue was read", async () => {
  const { A, B } = world.people;
  for (const person of [A, B]) {
    await sqlAll("UPDATE client_event_queue SET next_attempt_at = ? WHERE event_id = ? RETURNING event_id", [
      person.id === "A" ? "2000-01-01T00:00:00.000Z" : "2000-01-02T00:00:00.000Z",
      person.webhook.queuedEventId,
    ]);
  }
  const delivered: string[] = [];
  let markEntered!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { markEntered = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  const worker = createDeliveryWorker({
    async transport({ url }) {
      delivered.push(new URL(url).pathname);
      if (url.endsWith("/a")) {
        markEntered();
        await released;
      }
      return { bodyText: "", errorMessage: null, latencyMs: 0, statusCode: 200 };
    },
  });
  const tick = worker.tick();
  await Promise.race([
    entered,
    tick.then(() => { throw new Error("the first queued event never reached transport"); }),
  ]);
  await removedBetweenAdmissionAndDispatch(async () => {
    release();
    await tick;
    assert.deepEqual(delivered, ["/hook/a"]);
  });
});

test("a removal after admission but before dispatch drops the delivery", async () => {
  const { B } = world.people;
  await sqlAll("UPDATE client_event_queue SET status = 'pending', next_attempt_at = ? WHERE event_id = ? RETURNING event_id", ["2000-01-01T00:00:00.000Z", B.webhook.queuedEventId]);
  let removed: Promise<unknown> | undefined;
  let sent = false;
  const worker = createDeliveryWorker({
    get randomJitterFactor() {
      // This getter runs after the claim and before processOne's check.
      removed ??= sqlAll("UPDATE people SET removed_at = 1 WHERE subject_id = ? RETURNING subject_id", [B.subject]);
      return () => 1;
    },
    async transport() {
      sent = true;
      return { bodyText: "", errorMessage: null, latencyMs: 0, statusCode: 200 };
    },
  });
  try {
    await worker.tick();
    await removed;
    assert.ok(removed);
    assert.equal(sent, false);
    const [row] = await sqlAll<{ status: string }>("SELECT status FROM client_event_queue WHERE event_id = ?", [B.webhook.queuedEventId]);
    assert.equal(row?.status, "dropped");
  } finally {
    // Later tests use this person's connection and require an active owner.
    await sqlAll("UPDATE people SET removed_at = NULL WHERE subject_id = ? RETURNING subject_id", [B.subject]);
  }
});

test("a removal after the final check prevents delivery", async () => {
  const { B } = world.people;
  await sqlAll("UPDATE client_event_queue SET status = 'pending', next_attempt_at = ? WHERE event_id = ? RETURNING event_id", ["2000-01-01T00:00:00.000Z", B.webhook.queuedEventId]);
  let sent = false;
  const worker = createDeliveryWorker({
    beforeSendForTest: async () => { await sqlAll("UPDATE people SET removed_at = 1 WHERE subject_id = ? RETURNING subject_id", [B.subject]); },
    async transport() { sent = true; return { bodyText: "", errorMessage: null, latencyMs: 0, statusCode: 200 }; },
  });
  try {
    await worker.tick();
    assert.equal(sent, false);
  } finally {
    await sqlAll("UPDATE people SET removed_at = NULL WHERE subject_id = ? RETURNING subject_id", [B.subject]);
  }
});

test("run admission checks the owner after the connection was queued", async () => {
  const connectorInstanceStore = world.backend === "sqlite"
    ? createSqliteConnectorInstanceStore()
    : createPostgresConnectorInstanceStore();
  const admit = (person: Person) => admitOwnerRunConnection({
    connectorId: person.connectorId,
    connectorInstanceId: person.scheduleConnectionId,
    connectorInstanceStore,
    ownerSubjectId: person.subject,
  });
  const { A, B } = world.people;
  assert.equal((await admit(B)).connectorInstanceId, B.scheduleConnectionId);
  await removedBetweenAdmissionAndDispatch(async () => {
    await assert.rejects(admit(B), { code: "person_inactive" });
    assert.equal((await admit(A)).connectorInstanceId, A.scheduleConnectionId);
  });
});

test("removal during a delivery drops it without recording an attempt", async () => {
  const { A, B } = world.people;
  const person = await createPeopleStore().findBySubject(B.subject);
  assert.ok(person);
  try {
    await sqlAll("UPDATE client_event_queue SET status = 'pending', next_attempt_at = ? WHERE event_id = ? RETURNING event_id", ["2000-01-01T00:00:00.000Z", B.webhook.queuedEventId]);
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const resumed = new Promise<void>((resolve) => { release = resolve; });
    const worker = createDeliveryWorker({
      async transport() {
        entered();
        await resumed;
        return { bodyText: "unavailable", errorMessage: null, latencyMs: 1, statusCode: 503 };
      },
    });
    const tick = worker.tick();
    await Promise.race([started, tick.then(() => { throw new Error("delivery did not start"); })]);
    try {
      assert.equal((await changePersonAccess({ action: "remove", actorSubject: A.subject, targetPersonId: person.personId })).kind, "changed");
    } finally {
      release();
    }
    await tick;
    const [row] = await sqlAll<{ status: string; attempts: number }>(
      "SELECT q.status, COUNT(a.attempt_id) AS attempts FROM client_event_queue q LEFT JOIN client_event_attempts a ON a.queue_id = q.queue_id WHERE q.event_id = ? GROUP BY q.queue_id, q.status",
      [B.webhook.queuedEventId],
    );
    assert.equal(row?.status, "dropped");
    assert.equal(Number(row?.attempts), 0);
    const page = await fetch(new URL("/owner/people", world.asUrl), {
      headers: { Accept: "text/html", Cookie: A.sessionCookie },
    });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.doesNotMatch(html, /webhook sends recorded at or after removal/iu);

  } finally {
    await sqlAll("UPDATE people SET removed_at = NULL WHERE subject_id = ? RETURNING subject_id", [B.subject]);
  }
});

test("connector-wide push recipients include only active people with that connector", async () => {
  const { resolvePushRecipients } = await import("../server/push-recipients.ts");
  const store = world.backend === "sqlite" ? createSqliteConnectorInstanceStore() : createPostgresConnectorInstanceStore();
  const { A, B } = world.people;
  await createPeopleStore().createPerson({ isAdmin: false, name: "No connection", signInName: "no-connection", subjectId: "person_no_connection", verifier: null });
  const recipients = async (instanceId: string | null, connectorId = A.connectorId) => (await resolvePushRecipients({
    connectorId, instanceId, store, log: { warn: () => undefined },
  })).recipients;
  assert.deepEqual(new Set(await recipients(null)), new Set([A.subject, B.subject]));
  assert.deepEqual(await recipients(A.scheduleConnectionId), [A.subject]);
  for (const field of ["removed_at", "paused_at"]) {
    await sqlAll(`UPDATE people SET ${field} = ? WHERE subject_id = ? RETURNING subject_id`, [1, B.subject]);
    try { assert.deepEqual(await recipients(null), [A.subject]); }
    finally { await sqlAll(`UPDATE people SET ${field} = NULL WHERE subject_id = ? RETURNING subject_id`, [B.subject]); }
  }
  const logs: string[] = [];
  await sqlAll("UPDATE people SET paused_at = ? WHERE subject_id IN (?, ?) RETURNING subject_id", [1, A.subject, B.subject]);
  try {
    assert.deepEqual((await resolvePushRecipients({ connectorId: A.connectorId, instanceId: null, store, log: { warn: (s: string) => logs.push(s) } })).recipients, []);
    assert.equal(logs.length, 1);
  } finally {
    await sqlAll("UPDATE people SET paused_at = NULL WHERE subject_id IN (?, ?) RETURNING subject_id", [A.subject, B.subject]);
  }
});

test("scheduled connection admission rejects paused and removed owners without falling back", async () => {
  const store = world.backend === "sqlite" ? createSqliteConnectorInstanceStore() : createPostgresConnectorInstanceStore();
  const { A, B } = world.people;
  const admit = (subject: string) => admitOwnerRunConnection({ connectorId: B.connectorId, connectorInstanceId: B.scheduleConnectionId, connectorInstanceStore: store, ownerSubjectId: subject });
  assert.equal((await admit(B.subject)).ownerSubjectId, B.subject);
  for (const field of ["removed_at", "paused_at"]) {
    await sqlAll(`UPDATE people SET ${field} = ? WHERE subject_id = ? RETURNING subject_id`, [1, B.subject]);
    try {
      await assert.rejects(admit(B.subject), { code: "person_inactive" });
      await assert.rejects(admit(A.subject));
    } finally { await sqlAll(`UPDATE people SET ${field} = NULL WHERE subject_id = ? RETURNING subject_id`, [B.subject]); }
  }
});

peopleTest("webhook-transport-removal-window", async () => {
  const { B } = world.people;
  await sqlAll("UPDATE client_event_subscriptions SET status = 'active' WHERE subscription_id = ? RETURNING subscription_id", [B.webhook.subscriptionId]);
  await sqlAll("UPDATE client_event_queue SET status = 'pending', next_attempt_at = ? WHERE event_id = ? RETURNING event_id", ["2000-01-01T00:00:00.000Z", B.webhook.queuedEventId]);
  const sent: { url: string; body: string }[] = [];
  let entered = false;
  let secondWorker: ReturnType<typeof createDeliveryWorker>;
  const options = {
    async transport(request) {
      sent.push(request);
      if (!entered) {
        entered = true;
        await secondWorker.tick();
        await sqlAll("UPDATE people SET removed_at = 1 WHERE subject_id = ? RETURNING subject_id", [B.subject]);
      }
      return { bodyText: "", errorMessage: null, latencyMs: 0, statusCode: 200 };
    },
  } satisfies Parameters<typeof createDeliveryWorker>[0];
  secondWorker = createDeliveryWorker(options);
  try {
    await createDeliveryWorker(options).tick();
  } finally {
    await sqlAll("UPDATE people SET removed_at = NULL WHERE subject_id = ? RETURNING subject_id", [B.subject]);
  }
  assert.equal(sent[0]?.url, "http://localhost:9/hook/b");
  assert.match(sent[0]?.body ?? "", /"private_to":"b"/);
  assert.equal(sent.length, 1, "multiple workers sent the same delivery");
});

test("expired webhook claim can be retried, but its late response cannot change the queue", async () => {
  const { B } = world.people;
  await sqlAll("UPDATE client_event_subscriptions SET status = 'active' WHERE subscription_id = ? RETURNING subscription_id", [B.webhook.subscriptionId]);
  await sqlAll("UPDATE client_event_queue SET status = 'pending', attempt_count = 0, next_attempt_at = ? WHERE event_id = ? RETURNING event_id", ["2000-01-01T00:00:00.000Z", B.webhook.queuedEventId]);
  let entered!: () => void;
  let release!: () => void;
  const sending = new Promise<void>((resolve) => { entered = resolve; });
  const resumed = new Promise<void>((resolve) => { release = resolve; });
  let now = Date.now();
  const successful = { bodyText: "", errorMessage: null, latencyMs: 0, statusCode: 200 };
  const first = createDeliveryWorker({
    nowMs: () => now,
    async transport() {
      entered();
      await resumed;
      return { ...successful, statusCode: 410 };
    },
  });
  const firstTick = first.tick();
  await Promise.race([sending, firstTick.then(() => assert.fail("expected transport to start"))]);
  try {
    const restarted = createDeliveryWorker({ nowMs: () => now, transport: async () => successful });
    assert.equal((await restarted.tick()).attempted, 0, "a second worker cannot send while the claim is live");
    now += 120_000;
    assert.equal((await restarted.tick()).attempted, 1, "an expired claim is recoverable");
  } finally {
    release();
    await firstTick;
  }
  const [row] = await sqlAll<{ status: string; attempt_count: number; deliveries: number }>(
    `SELECT q.status, q.attempt_count, (SELECT COUNT(*) FROM client_event_attempts a WHERE a.queue_id = q.queue_id) AS deliveries
     FROM client_event_queue q WHERE q.event_id = ?`,
    [B.webhook.queuedEventId],
  );
  assert.equal(row?.status, "delivered");
  assert.equal(row?.attempt_count, 1);
  assert.equal(Number(row?.deliveries), 1);
  const [sub] = await sqlAll<{ status: string }>(
    "SELECT status FROM client_event_subscriptions WHERE subscription_id = ?",
    [B.webhook.subscriptionId],
  );
  assert.equal(sub?.status, "active", "expired worker's late 410 cannot disable the subscription");
});

async function enqueueWebhookControl(subscriptionId: string, eventId: string): Promise<void> {
  const now = new Date().toISOString();
  await getDefaultClientEventSubscriptionStore().enqueueEvent({
    enqueuedAt: now, eventId, eventType: "records.changed", nextAttemptAt: now,
    payloadJson: JSON.stringify({ private_to: "b" }), subscriptionId,
  });
}

async function webhookReceipt(eventId: string) {
  return (await sqlAll<{ status: string; last_error: string | null; delivery_claim_id: string | null; attempts: number }>(
    `SELECT q.status, q.last_error, q.delivery_claim_id,
       (SELECT COUNT(*) FROM client_event_attempts a WHERE a.queue_id = q.queue_id) AS attempts
     FROM client_event_queue q WHERE q.event_id = ?`,
    [eventId],
  ))[0];
}

test("removal during default transport DNS validation stops dispatch", async () => {
  const { A, B } = world.people;
  const member = await createPeopleStore().findBySubject(B.subject);
  assert.ok(member);
  await sqlAll(
    "UPDATE client_event_subscriptions SET status = 'active', callback_url = ? WHERE subscription_id = ? RETURNING subscription_id",
    ["https://webhook.example.test/people/b", B.webhook.subscriptionId],
  );

  const dispatched: string[] = [];
  let entered!: () => void;
  let release!: () => void;
  const lookupStarted = new Promise<void>((resolve) => { entered = resolve; });
  const resumeLookup = new Promise<void>((resolve) => { release = resolve; });
  let holdLookup = false;
  const worker = createDeliveryWorker({
    defaultTransportDeps: {
      async dnsLookupImpl() {
        if (holdLookup) {
          entered();
          await resumeLookup;
        }
        return [{ address: "93.184.216.34" }];
      },
      lookupTimeout: () => new AbortController().signal,
      async fetchImpl(input, init) {
        assert.equal(String(input), "https://webhook.example.test/people/b");
        dispatched.push(String(init?.body));
        return new Response(null, { status: 200 });
      },
    },
  });

  const activeEvent = "evt_webhook_dns_active";
  await enqueueWebhookControl(B.webhook.subscriptionId, activeEvent);
  assert.equal((await worker.tick()).attempted, 1);
  assert.equal(dispatched.length, 1);
  assert.match(dispatched[0] ?? "", /"private_to":"b"/u);
  const activeReceipt = await webhookReceipt(activeEvent);
  assert.equal(activeReceipt?.status, "delivered");
  assert.equal(Number(activeReceipt?.attempts), 1);
  assert.equal(activeReceipt?.delivery_claim_id, null);

  const removedEvent = "evt_webhook_dns_removed";
  await enqueueWebhookControl(B.webhook.subscriptionId, removedEvent);
  holdLookup = true;
  const tick = worker.tick();
  try {
    await Promise.race([lookupStarted, tick.then(() => assert.fail("expected the DNS lookup to start"))]);
    assert.equal((await changePersonAccess({ action: "remove", actorSubject: A.subject, targetPersonId: member.personId })).kind, "changed");
  } finally {
    release();
    await tick;
    const current = await createPeopleStore().findBySubject(B.subject);
    if (current?.removedAt != null) {
      assert.equal((await changePersonAccess({ action: "restore", actorSubject: A.subject, targetPersonId: member.personId })).kind, "changed");
    }
  }
  assert.equal(dispatched.length, 1, "a removal during DNS must prevent network dispatch");
  const refusedReceipt = await webhookReceipt(removedEvent);
  assert.equal(refusedReceipt?.status, "dropped");
  assert.equal(refusedReceipt?.last_error, "person_inactive");
  assert.equal(refusedReceipt?.delivery_claim_id, null);
  assert.equal(Number(refusedReceipt?.attempts), 0);
});

test("a webhook response cannot change a subscription after removal at the transition", async () => {
  const { A, B } = world.people;
  const member = await createPeopleStore().findBySubject(B.subject);
  assert.ok(member);
  await sqlAll("UPDATE client_event_subscriptions SET status = 'active' WHERE subscription_id = ? RETURNING subscription_id", [B.webhook.subscriptionId]);
  const eventId = "evt_webhook_removed_at_transition";
  await enqueueWebhookControl(B.webhook.subscriptionId, eventId);
  let removed = false;
  const worker = createDeliveryWorker({
    async transport() {
      return { bodyText: "", errorMessage: null, latencyMs: 0, statusCode: 410 };
    },
    async beforeSubscriptionTransitionForTest() {
      const result = await changePersonAccess({ action: "remove", actorSubject: A.subject, targetPersonId: member.personId });
      assert.equal(result.kind, "changed");
      removed = true;
    },
  });
  try {
    await worker.tick();
    assert.ok(removed);
    assert.equal((await getDefaultClientEventSubscriptionStore().getSubscriptionById(B.webhook.subscriptionId))?.status, "deleted",
      "the response cannot restore status on a removed subscription");
    const receipt = await webhookReceipt(eventId);
    assert.equal(receipt?.status, "dropped");
    assert.equal(receipt?.delivery_claim_id, null);
    assert.equal(Number(receipt?.attempts), 0);
  } finally {
    if (removed) {
      assert.equal((await changePersonAccess({ action: "restore", actorSubject: A.subject, targetPersonId: member.personId })).kind, "changed");
    }
  }
});

registerCompletenessCheck("people-access-fence.test.ts");
