// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * How long a person stays signed in. A session ends after 30 days without use.
 * Each use pushes the end out to 30 days from that use, never past 90 days
 * after sign-in. An operator who sets their own lifetime gets exactly
 * that. All times are passed in, so nothing here waits.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { createOwnerSessionController } from "../server/owner-session.ts";
import {
	OWNER_SESSION_ABSOLUTE_MAX_SECONDS,
	OWNER_SESSION_DEFAULT_TTL_SECONDS,
	OWNER_SESSION_ROLLING_IDLE_SECONDS,
} from "../server/owner-session-constants.ts";
import { getOwnerSessionStore } from "../server/stores/owner-session-store.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";

const DAY = 24 * 60 * 60;
const ROLLING = {
	absoluteMaxSeconds: OWNER_SESSION_ABSOLUTE_MAX_SECONDS,
	idleSeconds: OWNER_SESSION_ROLLING_IDLE_SECONDS,
};

test("the numbers: 30 idle days, 90 days at most", () => {
	assert.equal(OWNER_SESSION_DEFAULT_TTL_SECONDS, 30 * DAY);
	assert.equal(OWNER_SESSION_ROLLING_IDLE_SECONDS, 30 * DAY);
	assert.equal(OWNER_SESSION_ABSOLUTE_MAX_SECONDS, 90 * DAY);
});

eachBackend(
	"a used session rolls forward, capped at 90 days after sign-in",
	async () => {
		const people = createPeopleStore();
		await people.adoptInstallOwner("owner_local");
		const store = getOwnerSessionStore();
		const signedIn = 1_800_000_000;
		const record = {
			deviceKey: "device-1",
			exp: signedIn + 30 * DAY,
			iat: signedIn,
			idHash: "roll-1",
			ipAddress: null,
			label: "Laptop",
			lastSeenAt: signedIn,
			publicId: "public-roll-1",
			revokedAt: null,
			sub: "owner_local",
			userAgent: null,
		};
		assert.equal(await store.createSession(record), true);
		const expiry = async () =>
			(await store.listSessions(personScopeFromCheckedSubject("owner_local", "owner_session"), signedIn))[0]?.exp;

		assert.equal(await expiry(), signedIn + 30 * DAY, "starts at 30 days");
		await store.touchSession(personScopeFromCheckedSubject("owner_local", "owner_session"), "roll-1", signedIn + 2 * DAY, ROLLING);
		assert.equal(
			await expiry(),
			signedIn + 32 * DAY,
			"use on day 2 reaches day 32",
		);
		await store.touchSession(personScopeFromCheckedSubject("owner_local", "owner_session"), "roll-1", signedIn + 2 * DAY + 10, ROLLING);
		assert.equal(
			await expiry(),
			signedIn + 32 * DAY,
			"use within 30 seconds changes nothing",
		);
		// A session that ended is never revived, so keep using it before it ends.
		await store.touchSession(personScopeFromCheckedSubject("owner_local", "owner_session"), "roll-1", signedIn + 31 * DAY, ROLLING);
		assert.equal(await expiry(), signedIn + 61 * DAY, "use on day 31 reaches day 61");
		await store.touchSession(personScopeFromCheckedSubject("owner_local", "owner_session"), "roll-1", signedIn + 55 * DAY, ROLLING);
		assert.equal(await expiry(), signedIn + 85 * DAY, "use on day 55 reaches day 85");
		await store.touchSession(personScopeFromCheckedSubject("owner_local", "owner_session"), "roll-1", signedIn + 80 * DAY, ROLLING);
		assert.equal(
			await expiry(),
			signedIn + 90 * DAY,
			"use on day 80 stops at day 90",
		);
		await store.touchSession(personScopeFromCheckedSubject("owner_local", "owner_session"), "roll-1", signedIn + 85 * DAY, ROLLING);
		assert.equal(await expiry(), signedIn + 90 * DAY, "the cap holds");
		await store.touchSession(personScopeFromCheckedSubject("owner_local", "owner_session"), "roll-1", signedIn + 86 * DAY + 100);
		assert.equal(
			await expiry(),
			signedIn + 90 * DAY,
			"without a window nothing is extended",
		);
	},
);

eachBackend(
	"an operator-set lifetime is exact: the session and its cookie last that long",
	async () => {
		const people = createPeopleStore();
		await people.adoptInstallOwner("owner_local");
		const store = getOwnerSessionStore();
		const controller = createOwnerSessionController({
			enabled: true,
			sessionStore: store,
			sessionTtlSeconds: 3600,
			subjectId: "owner_local",
		});
		const header = await controller.issueSessionCookieHeader(
			{},
			{ label: "x" },
		);
		assert.ok(header);
		const before = (await store.listSessions(personScopeFromCheckedSubject("owner_local", "owner_session"), 0))[0];
		assert.ok(before);
		assert.equal(before.exp - before.iat, 3600);
		assert.match(header, /Max-Age=3600(;|$)/u);
	},
);

eachBackend(
	"with no lifetime set, a new session lasts 30 days and its cookie lasts 90",
	async () => {
		const people = createPeopleStore();
		await people.adoptInstallOwner("owner_local");
		const store = getOwnerSessionStore();
		const controller = createOwnerSessionController({
			enabled: true,
			sessionStore: store,
			subjectId: "owner_local",
		});
		const header = await controller.issueSessionCookieHeader(
			{},
			{ label: "x" },
		);
		assert.ok(header);
		const record = (await store.listSessions(personScopeFromCheckedSubject("owner_local", "owner_session"), 0))[0];
		assert.ok(record);
		assert.equal(record.exp - record.iat, 30 * DAY);
		assert.match(header, new RegExp(`Max-Age=${90 * DAY}`, "u"));
	},
);
