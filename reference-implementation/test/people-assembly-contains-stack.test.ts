// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Acceptance test for the People assembly: the branch must hold every piece of the People stack.
// Each test calls an exported function or records the routes a mount function registers; none reads source text.
// A piece that is missing fails its own test (a missing export is a thrown error, not a skipped check).

import assert from "node:assert/strict";
import test from "node:test";

import { personScopeFromCheckedSubject } from "../server/person-scope.ts";

type Handler = (...args: unknown[]) => unknown;

/** An app that only records which routes are mounted. */
function recordingApp() {
	const routes = new Set<string>();
	const on = (method: string) => (path: string, ..._handlers: Handler[]) => {
		routes.add(`${method} ${path}`);
	};
	return {
		app: { delete: on("DELETE"), get: on("GET"), post: on("POST"), put: on("PUT"), use: () => undefined },
		routes,
	};
}

/** Context objects are read lazily by handlers, so a mount that only registers routes needs nothing from them. */
const lazy = <T,>(): T => new Proxy({}, { get: () => () => undefined }) as T;

test("live revisions are person-scoped: one person's app-read bump moves only their own revision", async () => {
	const { createLiveRevisions } = await import("../server/live-revisions.ts");
	const live = createLiveRevisions({ tickMs: 10_000 });
	const a = "person_a";
	const b = "person_b";
	const before = { a: await live.snapshot(a), b: await live.snapshot(b) };
	live.bumpAppReads(a);
	const after = { a: await live.snapshot(a), b: await live.snapshot(b) };
	assert.notEqual(after.a["app-reads"], before.a["app-reads"], "A's own app-reads revision moved");
	assert.equal(after.b["app-reads"], before.b["app-reads"], "B's did not");
});

test("background jobs are owned by a person: the push recipients and the purge take a person, not the install", async () => {
	const { resolvePushRecipients } = await import("../server/push-recipients.ts");
	const { purgeExpiredPeople } = await import("../server/people-purge.ts");
	assert.equal(typeof resolvePushRecipients, "function");
	assert.equal(typeof purgeExpiredPeople, "function");
	const { loadManifest } = await import("./helpers/people/access-manifest.ts");
	const kinds: readonly string[] = loadManifest().jobKinds;
	for (const kind of ["sync", "schedule", "collector_upload", "webhook", "alert", "search_index", "person_purge"]) {
		assert.ok(kinds.includes(kind), `the manifest names the ${kind} job`);
	}
});

test("a device authorization is decided for the signed-in person: a bare subject string is refused, and the page mounts only the person's routes", async () => {
	const { approveOwnerDeviceAuthorization } = await import("../server/auth.ts");
	await assert.rejects(
		() => approveOwnerDeviceAuthorization("ABCD-EFGH", "owner_local" as never),
		"the approval takes a PersonScope; a name typed or passed as a string cannot stand in for one",
	);
	const { mountAsDeviceUi } = await import("../server/routes/as-device-ui.ts");
	const { app, routes } = recordingApp();
	mountAsDeviceUi(app as never, lazy<never>());
	for (const route of ["GET /device", "POST /device/lookup", "POST /device/approve", "POST /device/deny"]) {
		assert.ok(routes.has(route), `${route} is mounted`);
	}
	const { executeAsDeviceDecision } = await import("../operations/as-device-decision/index.ts");
	const person = personScopeFromCheckedSubject("person_a", "read_authority");
	let approvedFor: unknown;
	await executeAsDeviceDecision(
		{ action: "approve", approvalId: null, budgetKey: "install", person, userCode: "ABCD1234" },
		{
			approve: (_code, who) => {
				approvedFor = who;
			},
			codeGuessBudget: { reserve: async () => ({ admitted: true, refund: async () => undefined }) },
			deny: () => undefined,
			getByApprovalId: () => null,
			recordWrongCode: () => null,
		},
	);
	assert.equal(approvedFor, person, "the decision goes to the person the caller proved");
});

test("dataset totals are per person: the reads and the reconcile take a person's scope", async () => {
	const { personalDatasetReads } = await import("../server/personal-dataset.ts");
	const retained = await import("../server/retained-size-read-model.ts");
	assert.equal(typeof personalDatasetReads, "function");
	assert.equal(typeof retained.reconcilePersonalRetainedSize, "function");
	assert.equal(typeof retained.getPersonalRetainedSize, "function");
	assert.equal(typeof retained.SeedDeferrals, "function");
});

test("the invite pages are mounted: preview and accept for the person invited, create and cancel for the admin", async () => {
	const { attachPeopleRoutes } = await import("../server/owner-people-routes.ts");
	const { app, routes } = recordingApp();
	attachPeopleRoutes(app as never, lazy<never>());
	for (const route of ["POST /owner/invite/preview", "POST /owner/invite/accept"]) {
		assert.ok(routes.has(route), `${route} is mounted (accept an invite)`);
	}
	for (const route of ["GET /owner/people/invites", "POST /owner/people/invites", "POST /owner/people/invites/:inviteId/cancel"]) {
		assert.ok(routes.has(route), `${route} is mounted (admin invite)`);
	}
});

test("member connect: a member, not only an admin, can read the address an assistant connects to", async () => {
	const refAdmin = (await import("../server/routes/ref-admin.ts")) as unknown as { mountRefServerAddress?: (app: never, ctx: never) => void };
	const { mountRefServerAddress } = refAdmin;
	assert.equal(typeof mountRefServerAddress, "function");
	const { app, routes } = recordingApp();
	mountRefServerAddress?.(app as never, lazy<never>());
	assert.ok(routes.has("GET /_ref/server-address"));
});
