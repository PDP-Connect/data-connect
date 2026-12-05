// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Several people on one install, place P6: a collector going silent sends its
 * alert to the person the server wiring names, not to the collector's owner.
 *
 * The real maintenance sweep runs on a 60 second interval. This test replaces
 * only `setInterval` with node's mock timers before the server starts and
 * ticks it once, so the server's own sweep, silence stage and push fan-out
 * run unchanged. The push endpoints are unreachable on purpose: the fan-out
 * stamps every subscription it tries, which shows who was notified.
 */

import assert from "node:assert/strict";
import { after, before, mock, test } from "node:test";

import { getDefaultConnectorAttentionStore } from "../server/stores/connector-attention-store.ts";
import { getDefaultDeviceExporterStore } from "../server/stores/device-exporter-store.ts";
import {
	createWebPushSubscriptionStore,
	type WebPushSubscriptionStore,
} from "../server/web-push-notifications.ts";
import {
	peopleTest,
	registerCompletenessCheck,
} from "./helpers/people/known-red.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

/** Only a guard so a dead sweep fails the test instead of hanging it. */
const SWEEP_GUARD_MS = 5000;

let world: PeopleWorld;
let recordingStore: WebPushSubscriptionStore;
/** Whose push subscriptions the server read, in order. Each read is one alert attempt. */
const subscriptionReads: string[] = [];
let firstRead: () => void = () => undefined;
const firstReadSeen = new Promise<void>((resolve) => {
	firstRead = resolve;
});

before(async () => {
	mock.timers.enable({ apis: ["setInterval"] });
	const real = createWebPushSubscriptionStore();
	recordingStore = {
		...real,
		listActiveRaw: (subject: unknown) => {
			subscriptionReads.push(String(subject));
			firstRead();
			return real.listActiveRaw(subject);
		},
	};
	world = await startPeopleWorld({ webPushSubscriptionStore: recordingStore });
});

after(async () => {
	mock.timers.reset();
	await world.close();
});

// P6. The silence callback passes the default owner to the push fan-out.
peopleTest("P6-silent-collector-alert-goes-to-its-owner", async () => {
	const b = world.people.B;
	const threeDaysAgo = new Date(
		Date.now() - 3 * 24 * 60 * 60 * 1000,
	).toISOString();
	await getDefaultDeviceExporterStore().markSourceInstanceHeartbeat(
		b.collector.deviceId,
		b.collector.sourceInstanceId,
		{
			receivedAt: threeDaysAgo,
			recordsPending: 1,
			status: "healthy",
		},
	);
	mock.timers.tick(60_000);
	let guard: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([
		firstReadSeen,
		new Promise<void>((resolve) => {
			guard = setTimeout(resolve, SWEEP_GUARD_MS);
		}),
	]);
	clearTimeout(guard);

	// The sweep must have run for B's collector and tried to alert someone.
	// These two checks fail with their own messages, so a dead sweep never
	// passes for the leak below.
	const open = await getDefaultConnectorAttentionStore().listOpenAttentionByConnectorInstanceIds(
		[b.collector.connectorInstanceId],
	);
	assert.ok(
		(open.get(b.collector.connectorInstanceId) ?? []).length > 0,
		"harness: the sweep opened no silence alert for B's collector connection",
	);
	assert.ok(
		subscriptionReads.length > 0,
		"harness: the sweep opened B's alert but never looked up any push subscription",
	);

	// The alert for B's connection was attempted. Whose subscription was it addressed to?
	assert.ok(
		!subscriptionReads.includes(world.people.A.subject),
		"B's silent collector sent an alert to A's push subscription",
	);
	assert.ok(
		subscriptionReads.includes(b.subject),
		"B's silent collector's alert was not addressed to B's own push subscription",
	);
});

test("test push reads only the signed-in person's subscriptions", async () => {
	subscriptionReads.length = 0;
	const originalListActiveRaw = recordingStore.listActiveRaw;
	recordingStore.listActiveRaw = (ownerSubjectId) => {
		subscriptionReads.push(String(ownerSubjectId));
		return [];
	};
	try {
		for (const person of [world.people.A, world.people.B]) {
			const response = await fetch(`${world.asUrl}/_ref/web-push/test`, {
				headers: { Accept: "application/json", Cookie: person.sessionCookie },
				method: "POST",
			});
			assert.equal(response.status, 200);
			const body = await response.json() as { attempted: number; failed: boolean; sent: number };
			assert.equal(body.attempted, 0);
			assert.equal(body.failed, false);
			assert.equal(body.sent, 0);
		}
		assert.deepEqual(subscriptionReads, [world.people.A.subject, world.people.B.subject]);
	} finally {
		recordingStore.listActiveRaw = originalListActiveRaw;
	}
});

registerCompletenessCheck("people-risk-push.test.ts");
