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
import { after, before, mock } from "node:test";

import { getDefaultDeviceExporterStore } from "../server/stores/device-exporter-store.ts";
import { getDefaultWebPushSubscriptionStore } from "../server/web-push-notifications.ts";
import {
	peopleTest,
	registerCompletenessCheck,
} from "./helpers/people/known-red.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;

before(async () => {
	mock.timers.enable({ apis: ["setInterval"] });
	world = await startPeopleWorld();
});

after(async () => {
	mock.timers.reset();
	await world.close();
});

async function lastUsed(subject: string): Promise<(string | null)[]> {
	const subscriptions = await getDefaultWebPushSubscriptionStore().list(
		subject,
		{
			activeOnly: false,
			includeEndpoint: true,
		},
	);
	return subscriptions.map(
		(subscription) => subscription?.last_used_at ?? null,
	);
}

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
	const deadline = Date.now() + 5000;
	let notifiedA: (string | null)[] = [];
	let notifiedB: (string | null)[] = [];
	while (Date.now() < deadline) {
		[notifiedA, notifiedB] = await Promise.all([
			lastUsed(world.people.A.subject),
			lastUsed(b.subject),
		]);
		if (notifiedA.some(Boolean) || notifiedB.some(Boolean)) break;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	assert.ok(
		!notifiedA.some(Boolean),
		"B's silent collector sent an alert to A's push subscription",
	);
	assert.ok(
		notifiedB.some(Boolean),
		"B's silent collector sent no alert to B's own push subscription",
	);
});

registerCompletenessCheck("people-risk-push.test.ts");
