// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The first-invite check on an install that existed before several people did.
 *
 * Before anyone can be invited, the admin picks their sign-in name and the
 * server checks that everything already on the install belongs to them: every
 * source, record, app, token, collector, webhook, schedule and alert. Anything
 * owned by nobody the install knows (a leftover subject, a record whose source
 * is gone) is reported, and inviting stays off. Only a passing check records
 * "inviting allowed".
 *
 * The three steps are each durable and safe to repeat, so an interrupted run
 * resumes by running again: pick the name, run the check (read-only), record
 * the result.
 */

import {
	type PeopleStore,
	type PersonRecord,
	sqlAll,
} from "./stores/people-store.ts";

export interface OwnershipCounts {
	readonly alerts: number;
	readonly apps: number;
	readonly collectors: number;
	readonly schedules: number;
	readonly sources: number;
	readonly tokens: number;
	readonly webhooks: number;
}

export interface OwnershipCheck {
	readonly counts: OwnershipCounts;
	readonly passed: boolean;
	/** What the admin reads: "Everything here is yours: 12 sources, 3 apps." or what has no owner. */
	readonly summary: string;
	/** Things that belong to nobody the install knows. `records` counts sources, not rows. */
	readonly unowned: OwnershipCounts & { readonly records: number };
}

const NOUNS: readonly (keyof OwnershipCounts)[] = [
	"sources",
	"apps",
	"tokens",
	"collectors",
	"webhooks",
	"schedules",
	"alerts",
];

async function count(sql: string, subjectId: string): Promise<number> {
	const row = (await sqlAll<{ n: number | string }>(sql, [subjectId]))[0];
	return Number(row?.n ?? 0);
}

/** Connection ids that have records, found with one index probe each instead of reading every record. */
const DISTINCT_RECORD_SOURCES = `
  WITH RECURSIVE ids(id) AS (
    SELECT min(connector_instance_id) FROM records
    UNION ALL
    SELECT (SELECT min(connector_instance_id) FROM records WHERE connector_instance_id > ids.id)
      FROM ids WHERE ids.id IS NOT NULL
  )
  SELECT id FROM ids WHERE id IS NOT NULL`;

async function countRecordSourcesWithoutOwner(
	subjectId: string,
): Promise<number> {
	const owned = new Set(
		(
			await sqlAll<{ connector_instance_id: string }>(
				"SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?",
				[subjectId],
			)
		).map((row) => row.connector_instance_id),
	);
	const withRecords = await sqlAll<{ id: string }>(DISTINCT_RECORD_SOURCES);
	return withRecords.filter((row) => !owned.has(row.id)).length;
}

const SCHEDULE_OWNED = `SELECT COUNT(*) AS n FROM connector_schedules s WHERE EXISTS
  (SELECT 1 FROM connector_instances c WHERE c.connector_instance_id = s.connector_instance_id AND c.owner_subject_id = ?)`;
const SCHEDULE_UNOWNED = `SELECT COUNT(*) AS n FROM connector_schedules s WHERE NOT EXISTS
  (SELECT 1 FROM connector_instances c WHERE c.connector_instance_id = s.connector_instance_id AND c.owner_subject_id = ?)`;

/** Count what `adminSubject` owns, and what belongs to nobody the install knows. */
export async function checkOwnership(
	adminSubject: string,
): Promise<OwnershipCheck> {
	const counts: OwnershipCounts = {
		alerts: await count(
			"SELECT COUNT(*) AS n FROM web_push_subscriptions WHERE owner_subject_id = ? AND revoked_at IS NULL",
			adminSubject,
		),
		apps: await count(
			"SELECT COUNT(DISTINCT client_id) AS n FROM grants WHERE subject_id = ?",
			adminSubject,
		),
		collectors: await count(
			"SELECT COUNT(*) AS n FROM device_exporters WHERE owner_subject_id = ? AND revoked_at IS NULL",
			adminSubject,
		),
		schedules: await count(SCHEDULE_OWNED, adminSubject),
		sources: await count(
			"SELECT COUNT(*) AS n FROM connector_instances WHERE owner_subject_id = ?",
			adminSubject,
		),
		tokens: await count(
			"SELECT COUNT(*) AS n FROM tokens WHERE subject_id = ? AND revoked = FALSE",
			adminSubject,
		),
		webhooks: await count(
			"SELECT COUNT(*) AS n FROM client_event_subscriptions WHERE subject_id = ?",
			adminSubject,
		),
	};
	const unowned = {
		alerts: await count(
			"SELECT COUNT(*) AS n FROM web_push_subscriptions WHERE owner_subject_id <> ? AND revoked_at IS NULL",
			adminSubject,
		),
		apps: await count(
			"SELECT COUNT(DISTINCT client_id) AS n FROM grants WHERE subject_id <> ?",
			adminSubject,
		),
		collectors: await count(
			"SELECT COUNT(*) AS n FROM device_exporters WHERE owner_subject_id <> ? AND revoked_at IS NULL",
			adminSubject,
		),
		records: await countRecordSourcesWithoutOwner(adminSubject),
		schedules: await count(SCHEDULE_UNOWNED, adminSubject),
		sources: await count(
			"SELECT COUNT(*) AS n FROM connector_instances WHERE owner_subject_id <> ?",
			adminSubject,
		),
		tokens: await count(
			"SELECT COUNT(*) AS n FROM tokens WHERE subject_id <> ? AND revoked = FALSE",
			adminSubject,
		),
		webhooks: await count(
			"SELECT COUNT(*) AS n FROM client_event_subscriptions WHERE subject_id <> ?",
			adminSubject,
		),
	};
	const found = [
		...NOUNS.filter((noun) => unowned[noun] > 0).map(
			(noun) => `${unowned[noun]} ${noun}`,
		),
		...(unowned.records > 0
			? [`records from ${unowned.records} sources that are not yours`]
			: []),
	];
	if (found.length > 0) {
		return {
			counts,
			passed: false,
			summary: `Some things here have no owner: ${found.join(", ")}. Inviting stays off until they are sorted out.`,
			unowned,
		};
	}
	const have = NOUNS.filter((noun) => counts[noun] > 0).map(
		(noun) => `${counts[noun]} ${noun}`,
	);
	return {
		counts,
		passed: true,
		summary: `Everything here is yours${have.length > 0 ? `: ${have.join(", ")}` : ""}.`,
		unowned,
	};
}

export type FirstInviteStep = "name_saved" | "checked";

export interface FirstInviteResult {
	readonly invitingAllowed: boolean;
	readonly ownership: OwnershipCheck | null;
	readonly signInName: string;
}

export type FirstInviteOutcome =
	| ({ readonly kind: "ok" } & FirstInviteResult)
	| { readonly kind: "name_taken" }
	| { readonly kind: "name_locked" };

export interface FirstInviteOptions {
	/** Called after each step. Throwing stops the run there, as a crash would. */
	readonly checkpoint?: (step: FirstInviteStep) => void | Promise<void>;
}

/**
 * Run the first-invite check for `admin`. Safe to run again after any
 * interruption: the name step is idempotent, the check only reads, and
 * "inviting allowed" is written once and only when the check passes.
 */
export async function runFirstInviteCheck(
	people: PeopleStore,
	admin: PersonRecord,
	signInName: string,
	options: FirstInviteOptions = {},
): Promise<FirstInviteOutcome> {
	const checkpoint = options.checkpoint ?? (() => undefined);
	if ((await people.readInvitingAllowedAt()) !== null) {
		// Already passed. The name was fixed when it did.
		if (admin.signInName !== signInName) return { kind: "name_locked" };
		return { invitingAllowed: true, kind: "ok", ownership: null, signInName };
	}
	if (
		admin.signInName !== signInName &&
		!(await people.setSignInName(admin.subjectId, signInName))
	) {
		return { kind: "name_taken" };
	}
	await checkpoint("name_saved");
	const ownership = await checkOwnership(admin.subjectId);
	await checkpoint("checked");
	if (ownership.passed) await people.markInvitingAllowed();
	return {
		invitingAllowed: ownership.passed,
		kind: "ok",
		ownership,
		signInName,
	};
}
