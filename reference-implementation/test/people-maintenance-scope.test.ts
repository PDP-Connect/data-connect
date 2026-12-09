// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Scope guards and two-person isolation for the people-maintenance conversion:
 * consent-challenge expiry (SystemScope), person purge (SystemScope → PersonScope),
 * and first-invite check (PersonScope). Each test proves the owner-filter matters
 * for purge: removing the WHERE clause on consent_challenges would delete B's row
 * and cause the two-person assertion to fail.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { createConsentChallengeStore } from "../server/stores/consent-challenge-store.ts";
import { purgeExpiredPeople } from "../server/people-purge.ts";
import { runFirstInviteCheck } from "../server/people-upgrade.ts";
import {
	personScopeFromCheckedSubject,
	systemScope,
} from "../server/person-scope.ts";
import {
	createPeopleStore,
	PERSON_REMOVAL_RETENTION_SECONDS,
	sqlAll,
} from "../server/stores/people-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const SYSTEM = systemScope("people-maintenance-scope tests");

eachBackend("expireDue: SystemScope gate refuses a non-system call", async () => {
	const store = createConsentChallengeStore();
	const bogus = {} as never;
	await assert.rejects(
		() => store.expireDue(bogus, Date.now(), 10),
		/scope/iu,
	);
});

eachBackend(
	"expireDue: marks abandoned challenges from both persons as expired",
	async () => {
		const people = createPeopleStore();
		const owner = await people.adoptInstallOwner("pm-scope-owner");
		const personB = await people.createPerson({
			isAdmin: false,
			name: "Person B",
			signInName: null,
			subjectId: "pm-scope-b",
			verifier: null,
		});
		const scopeA = personScopeFromCheckedSubject(owner.subjectId, "owner_session");
		const scopeB = personScopeFromCheckedSubject(personB.subjectId, "owner_session");
		const store = createConsentChallengeStore();
		const now = Date.now();
		const past = now - 60_000;
		const ago = past - 1_000;
		await store.create(scopeA, {
			id: "ch-a",
			authorizeParams: {},
			client: {},
			createdAt: ago,
			expiresAt: past,
			renderModelInputs: {},
		});
		await store.create(scopeB, {
			id: "ch-b",
			authorizeParams: {},
			client: {},
			createdAt: ago,
			expiresAt: past,
			renderModelInputs: {},
		});
		const count = await store.expireDue(SYSTEM, now, 100);
		assert.ok(count >= 2, `expected at least 2 expired, got ${count}`);
		assert.equal(
			await store.readPending(scopeA, "ch-a"),
			null,
			"A's abandoned challenge is expired",
		);
		assert.equal(
			await store.readPending(scopeB, "ch-b"),
			null,
			"B's abandoned challenge is expired",
		);
	},
);

eachBackend(
	"purgeExpiredPeople: SystemScope gate refuses a non-system call",
	async () => {
		const bogus = {} as never;
		await assert.rejects(
			() =>
				purgeExpiredPeople({
					system: bogus,
					now: Date.now(),
					importBaseDir: join(tmpdir(), "pm-scope-unused"),
					deleteConnection: async () => {},
				}),
			/scope/iu,
		);
	},
);

eachBackend(
	"purge isolation: B's consent challenges survive A's purge",
	async () => {
		const people = createPeopleStore();
		const owner = await people.adoptInstallOwner("pm-purge-a");
		const personB = await people.createPerson({
			isAdmin: false,
			name: "Person B",
			signInName: null,
			subjectId: "pm-purge-b",
			verifier: null,
		});
		const scopeB = personScopeFromCheckedSubject(personB.subjectId, "owner_session");
		const store = createConsentChallengeStore();
		const future = Date.now() + 999_999;
		const ago = Date.now() - 2_000;
		await store.create(scopeB, {
			id: "ch-b2",
			authorizeParams: {},
			client: {},
			createdAt: ago,
			expiresAt: future,
			renderModelInputs: {},
		});

		const now = Math.floor(Date.now() / 1000);
		const cutoff = now - PERSON_REMOVAL_RETENTION_SECONDS;
		await sqlAll(
			"UPDATE people SET removed_at = ? WHERE subject_id = ? RETURNING subject_id",
			[cutoff - 1, owner.subjectId],
		);

		await purgeExpiredPeople({
			system: SYSTEM,
			now,
			importBaseDir: join(tmpdir(), "pm-purge-uploads"),
			deleteConnection: async () => {},
		});

		// B's challenge is untouched. Without the owner filter on the DELETE,
		// this purge would have deleted every row in consent_challenges and
		// this assertion would fail.
		assert.ok(
			await store.readPending(scopeB, "ch-b2"),
			"B's pending challenge survives A's purge",
		);
	},
);

eachBackend(
	"runFirstInviteCheck: PersonScope gate refuses a non-person call",
	async () => {
		const people = createPeopleStore();
		await people.adoptInstallOwner("pm-upgrade-owner");
		const bogus = {} as never;
		await assert.rejects(
			() => runFirstInviteCheck(people, bogus, "ada"),
			/scope/iu,
		);
	},
);

eachBackend(
	"runFirstInviteCheck: B cannot claim inviting-allowed using their own scope",
	async () => {
		const people = createPeopleStore();
		await people.adoptInstallOwner("pm-upgrade-a");
		const personB = await people.createPerson({
			isAdmin: false,
			name: "Person B",
			signInName: null,
			subjectId: "pm-upgrade-b",
			verifier: null,
		});
		const scopeB = personScopeFromCheckedSubject(personB.subjectId, "owner_session");
		await assert.rejects(
			() => runFirstInviteCheck(people, scopeB, "bea"),
			/person_inactive/u,
			"B is not an install-owner admin, so the check throws",
		);
		assert.equal(
			await people.readInvitingAllowedAt(),
			null,
			"inviting is still off after B's failed attempt",
		);
	},
);
