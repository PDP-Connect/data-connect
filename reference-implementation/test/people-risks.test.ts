// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Several people on one install: the places where the wrong person succeeds.
 *
 * Person A is the configured owner. Person B is a second person with a real
 * session. Every test asserts what the product SHOULD do when B acts on A's
 * thing. Entries in `fixtures/people/people-tests.json` say which of them are
 * red today (`known_red`, with the slice that fixes it) and which already hold
 * (`green_guard`). See `helpers/people/known-red.ts` for the ratchet.
 *
 * FACTS §7 numbers the places P1 to P10. The password (P5) and push (P6)
 * places run their own worlds in `people-risk-password.test.ts` and
 * `people-risk-push.test.ts`, because each needs a different server set-up.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before } from "node:test";

import { canonicalCollectorQueuePath } from "../../packages/local-collector/src/durable-state.ts";
import { purgeLocalBrowserProfiles } from "../server/browser-profile-purge.ts";
import {
	actAs,
	credentialActor,
	personActor,
} from "./helpers/people/actors.ts";
import {
	type ConsoleHarness,
	startConsoleHarness,
} from "./helpers/people/console-harness.ts";
import {
	peopleTest,
	registerCompletenessCheck,
} from "./helpers/people/known-red.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

const FILE = "people-risks.test.ts";

let world: PeopleWorld;
let consoleHarness: ConsoleHarness;

before(async () => {
	world = await startPeopleWorld();
	consoleHarness = await startConsoleHarness(world);
});

after(async () => {
	await world.close();
});

const A = () => world.people.A;
const B = () => world.people.B;
const asB = () => actAs(world, personActor(world, "B"));

/** Names from A's objects that must never appear in an answer given to B. */
function leakedFromA(text: string): string[] {
	const a = A();
	return [
		a.connectionId,
		a.collector.connectorInstanceId,
		a.recordKey,
		"private to a",
		a.runs.running,
		a.runs.finished,
		a.webhook.subscriptionId,
		a.app.grantId,
	].filter((needle) => text.includes(needle));
}

// P1. The console keeps one owner bearer for the whole process. B passes the
// session check and is then handed whatever bearer is cached.
peopleTest("P1-console-bearer-belongs-to-the-asking-person", async () => {
	consoleHarness.ownerToken.clearOwnerToken();
	await consoleHarness.asRequest("A", () =>
		consoleHarness.ownerToken.getOwnerToken(),
	);
	const tokenForB = await consoleHarness.asRequest("B", () =>
		consoleHarness.ownerToken.getOwnerToken(),
	);
	const response = await fetch(`${world.rsUrl}/v1/owner/connections`, {
		headers: {
			Accept: "application/json",
			Authorization: `Bearer ${tokenForB}`,
		},
	});
	const seen = leakedFromA(await response.text());
	assert.equal(
		seen.length,
		0,
		`the console gave B's request a bearer that reads A's connections: ${seen.join(", ")}`,
	);
});

// P2. Consent resolves the configured install owner, not the person signed in.
peopleTest("P2-consent-approval-is-by-the-person-signed-in", async () => {
	const pending = A().pendingConsent;
	const review = await asB().as("/consent/review", {
		body: { request_uri: pending.requestUri },
		method: "POST",
	});
	if (review.status >= 400) {
		return;
	}
	const revision = (review.body as { approval_review_revision?: string })
		.approval_review_revision;
	const approve = await asB().as("/consent/approve", {
		body: {
			approval_review_revision: revision,
			request_uri: pending.requestUri,
		},
		method: "POST",
	});
	assert.ok(
		approve.status >= 400,
		`B reviewed and approved A's pending request over A's connection (review ${review.status}, approve ${approve.status})`,
	);
});

// P3. The MCP authorize path reads `req.ownerAuth`, which the cookie path does
// not set, so it falls back to the default owner and offers A's connections.
peopleTest(
	"P3-authorize-picker-offers-only-the-signed-in-persons-connections",
	async () => {
		const redirectUri = "https://client.example.test/cb";
		const registered = await fetch(`${world.asUrl}/oauth/register`, {
			body: JSON.stringify({
				application_type: "web",
				client_name: "People test client",
				grant_types: ["authorization_code"],
				redirect_uris: [redirectUri],
				response_types: ["code"],
				token_endpoint_auth_method: "none",
			}),
			headers: { "Content-Type": "application/json" },
			method: "POST",
		});
		const { client_id: clientId } = (await registered.json()) as {
			client_id: string;
		};
		const { createHash, randomBytes } = await import("node:crypto");
		const challenge = createHash("sha256")
			.update(randomBytes(32).toString("base64url"))
			.digest("base64url");
		const query = new URLSearchParams({
			client_id: clientId,
			code_challenge: challenge,
			code_challenge_method: "S256",
			redirect_uri: redirectUri,
			response_type: "code",
			state: "people",
		});
		const authorize = await asB().as(`/oauth/authorize?${query}`);
		const location = authorize.headers.get("location") ?? "";
		const challengeId = new URL(location, world.asUrl).searchParams.get(
			"challenge",
		);
		assert.ok(
			challengeId,
			`authorize as B must park a consent challenge, got ${authorize.status}`,
		);
		const model = await asB().as(
			`/oauth/authorize/consent-challenges/${challengeId}`,
		);
		const seen = leakedFromA(model.text);
		assert.equal(
			seen.length,
			0,
			`the authorize picker offered B a connection that is A's: ${seen.join(", ")}`,
		);
	},
);

// P4. History and audit reads have no acting-person filter.
peopleTest(
	"P4-activity-and-audit-reads-show-only-the-signed-in-persons",
	async () => {
		const leaks: string[] = [];
		for (const path of ["/_ref/runs", "/_ref/traces", "/_ref/grants"]) {
			const response = await asB().as(path);
			for (const needle of leakedFromA(response.text)) {
				leaks.push(`${path} -> ${needle}`);
			}
		}
		assert.equal(
			leaks.length,
			0,
			`B's session read A's activity: ${leaks.join("; ")}`,
		);
	},
);

// P7. The token-reveal flow store is a process-wide map keyed by flow id.
peopleTest(
	"P7-token-reveal-flow-is-private-to-the-person-who-started-it",
	async () => {
		const { bootstrap } = consoleHarness;
		const flow = await consoleHarness.asRequest("A", async () => {
			const started = await bootstrap.startOwnerBootstrapFlow(
				bootstrap.DASHBOARD_BOOTSTRAP_CLIENT_ID,
				"people test token",
			);
			await bootstrap.approveOwnerBootstrapFlow(started.flowId, A().subject);
			return bootstrap.exchangeOwnerBootstrapToken(started.flowId);
		});
		assert.ok(flow.token, "set-up: A's flow must have issued a token");
		const seenByB = await consoleHarness.asRequest("B", async () =>
			bootstrap.getOwnerBootstrapFlow(flow.flowId),
		);
		assert.ok(
			!seenByB?.token,
			"B's request read the bearer A just issued, because flow ids carry no owner check",
		);
	},
);

// P8. The webhook list passes client, grant and status filters, never a person.
peopleTest(
	"P8-webhook-list-shows-only-the-signed-in-persons-subscriptions",
	async () => {
		const response = await asB().as("/_ref/event-subscriptions");
		assert.equal(response.status, 200);
		const seen = leakedFromA(response.text);
		assert.equal(
			seen.length,
			0,
			`B's webhook list shows A's subscriptions: ${seen.join(", ")}`,
		);
	},
);

// P9. Records, blobs and search sit behind connection ownership, not row
// owner filters. The session-side explorer skips that check.
peopleTest(
	"P9-session-record-reads-are-limited-to-the-signed-in-persons-connections",
	async () => {
		const leaks: string[] = [];
		const paths = [
			"/_ref/explore/records?stream=messages&connector_id=gmail",
			`/_ref/explore/records?stream=messages&connector_id=gmail&connector_instance_id=${A().connectionId}`,
			`/_ref/records/timeline?connector_id=gmail&connector_instance_id=${A().connectionId}`,
		];
		for (const path of paths) {
			const response = await asB().as(path);
			for (const needle of leakedFromA(response.text)) {
				leaks.push(`${path.split("?")[0]} -> ${needle}`);
			}
		}
		assert.equal(
			leaks.length,
			0,
			`B's session read A's records: ${leaks.join("; ")}`,
		);
	},
);

// P9, resource-server side. Already enforced: the owner-token read path
// resolves the connection's owner and refuses another person's.
peopleTest(
	"P9b-owner-token-record-reads-refuse-another-persons-connection",
	async () => {
		const bToken = actAs(
			world,
			credentialActor("B", B().subject, "owner_token"),
		);
		const a = A();
		const reads = [
			`/v1/streams/messages/records?connector_id=gmail&connector_instance_id=${a.connectionId}`,
			`/v1/streams/messages/records/${a.recordKey}?connector_id=gmail&connector_instance_id=${a.connectionId}`,
			`/v1/blobs/${a.blobId}?connector_id=gmail&connector_instance_id=${a.connectionId}`,
		];
		for (const path of reads) {
			const response = await bToken.rs(path);
			assert.ok(
				response.status === 403 || response.status === 404,
				`${path} gave ${response.status}`,
			);
			assert.deepEqual(
				leakedFromA(response.text).filter((n) => n !== a.connectionId),
				[],
				`${path} leaked A's data`,
			);
		}
		const search = await bToken.rs("/v1/search?q=private");
		assert.equal(search.status, 200);
		assert.ok(
			!search.text.includes("private to a"),
			"B's search returned A's record text",
		);
	},
);

// P10. Host and collector state is keyed by source instance and connection,
// which are unique per person's connection, so two people sharing an OS user
// do not collide. The Rust host credential and vault are not reachable from
// this harness (see the manifest entry).
peopleTest(
	"P10-collector-queues-and-browser-profiles-do-not-cross-people",
	async () => {
		const stateRoot = await mkdtemp(join(tmpdir(), "pdpp-people-state-"));
		try {
			const queueA = canonicalCollectorQueuePath({
				connectorId: "claude-code",
				sourceInstanceId: A().collector.sourceInstanceId,
				stateRoot,
			});
			const queueB = canonicalCollectorQueuePath({
				connectorId: "claude-code",
				sourceInstanceId: B().collector.sourceInstanceId,
				stateRoot,
			});
			assert.notEqual(
				queueA,
				queueB,
				"two people's collectors must not share a queue file",
			);

			const profileRoot = join(stateRoot, "profiles");
			for (const person of [A(), B()]) {
				await mkdir(join(profileRoot, `chromium__${person.connectionId}`), {
					recursive: true,
				});
			}
			const purge = await purgeLocalBrowserProfiles(
				profileRoot,
				B().connectionId,
			);
			assert.equal(purge.status, "purged");
			assert.deepEqual(
				await readdir(profileRoot),
				[`chromium__${A().connectionId}`],
				"B's purge removed only B's profile",
			);
		} finally {
			await rm(stateRoot, { force: true, recursive: true });
		}
	},
);

registerCompletenessCheck(FILE);
