// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What "Who can join" (R26) keeps, on SQLite and PostgreSQL: the rule, the groups each linked person's last sign-in
 * carried, who joined by the rule, who is not let back in, and the sign-ins turned away recently. The decision itself
 * is `decideArrival` in `../people-admission.ts`.
 */

import { createHash } from "node:crypto";
import {
	type AdmissionRule,
	type Arrival,
	type ArrivalDecision,
	decideArrival,
	groupsUnder,
	groupStanding,
	type PreviewPerson,
	ruleInForce,
	type ServiceGroups,
	type TurnedAwayReason,
} from "../people-admission.ts";
import type { OidcIdentity } from "../people-oidc.ts";
import { requireSystemScope, type SystemScope } from "../person-scope.ts";
import {
	ADMISSION_SQL,
	type AdmissionRow,
	admissionFromRow,
	ARRIVAL_LINK_SQL,
	type ArrivalLinkRow,
	arrivalFromRows,
	groupsFromStored,
	isoNow,
	JOINING_READY_SQL,
	NOT_LET_BACK_SQL,
	storedGroups,
	UPSERT_LINKED_LAST_GROUPS_SQL,
} from "./people-admission-sql.ts";
import { ACTIVE_ADMIN, type PersonRecord, sqlAll } from "./people-store.ts";

/** "Turned away recently" keeps this long and this many rows (R26 item 6). */
export const TURNED_AWAY_DAYS = 7;
export const TURNED_AWAY_ROWS = 20;

/** The rule and the groups claim for the service at `issuer`. */
export async function readAdmission(issuer: string): Promise<{ rule: AdmissionRule; groupsClaim: string }> {
	const [row] = await sqlAll<AdmissionRow>(ADMISSION_SQL, [issuer]);
	return admissionFromRow(row);
}

/** Whether the owner has passed the check under People that lets anyone new in. Once passed, it stays passed. */
export async function joiningReady(): Promise<boolean> {
	return (await sqlAll(JOINING_READY_SQL, [])).length > 0;
}

/**
 * The facts the decision needs about someone arriving through the active service. Their groups count only when read
 * under `claim`, the claim that decides now.
 */
export async function readArrival(
	identity: Pick<OidcIdentity, "issuer" | "subject" | "groups">,
	revision: string,
	claim: string,
): Promise<Arrival> {
	const [links, notLetBack] = await Promise.all([
		sqlAll<ArrivalLinkRow>(ARRIVAL_LINK_SQL, [revision, identity.issuer, identity.subject]),
		sqlAll(NOT_LET_BACK_SQL, [identity.issuer, identity.subject]),
	]);
	return arrivalFromRows(links, notLetBack, groupsUnder(claim, identity.groups));
}

/** The decision for a sign-in through the active service, from stored facts, and the rule in force that made it. */
export async function decideServiceArrival(
	identity: Pick<OidcIdentity, "issuer" | "subject" | "groups">,
	revision: string,
): Promise<{ decision: ArrivalDecision; rule: AdmissionRule }> {
	const [{ rule: saved, groupsClaim }, ready] = await Promise.all([readAdmission(identity.issuer), joiningReady()]);
	const rule = ruleInForce(saved, ready);
	return { decision: decideArrival(rule, await readArrival(identity, revision, groupsClaim)), rule };
}

/**
 * Save the rule for the active service. The admin and the service's revision are checked in the write itself, so a
 * demoted admin or a service changed meanwhile saves nothing.
 */
export async function saveAdmission(actorSubject: string, input: {
	revision: string;
	rule: AdmissionRule;
	groupsClaim: string;
}): Promise<boolean> {
	const rows = await sqlAll<{ singleton: number }>(
		`INSERT INTO people_oidc_admission(singleton, issuer, rule, groups_json, groups_claim, updated_at)
		SELECT 1, issuer, ?, ?, ?, ? FROM people_oidc_config
		WHERE slot = 'active' AND revision = ? AND EXISTS (SELECT 1 FROM people WHERE subject_id = ? AND ${ACTIVE_ADMIN})
		ON CONFLICT(singleton) DO UPDATE SET issuer = excluded.issuer, rule = excluded.rule, groups_json = excluded.groups_json,
			groups_claim = excluded.groups_claim, updated_at = excluded.updated_at
		RETURNING singleton`,
		[
			input.rule.kind, JSON.stringify(input.rule.kind === "groups" ? input.rule.groups : []), input.groupsClaim, isoNow(),
			input.revision, actorSubject,
		],
	);
	return rows.length === 1;
}

/**
 * Keep what the service sent at a person's sign-in through the active service, replacing the last: only for the
 * person this sign-in proved, and only while the service identity is still linked to them.
 */
export async function recordLastGroups(
	identity: Pick<OidcIdentity, "issuer" | "subject" | "groups">,
	person: PersonRecord,
	revision: string,
): Promise<void> {
	if (!identity.groups) return;
	await sqlAll(`${UPSERT_LINKED_LAST_GROUPS_SQL} RETURNING person_id`, [
		person.personId, identity.subject, storedGroups(identity.groups), isoNow(), revision, identity.issuer, identity.subject, person.personId,
	]);
}

function whoHash(identity: Pick<OidcIdentity, "issuer" | "subject">): string {
	return createHash("sha256").update(`${identity.issuer}\n${identity.subject}`).digest("base64url");
}

/**
 * Note a sign-in that was not let in (R26 item 6). The only thing kept about someone who has no DataConnect here:
 * the name the service sent, when, and why. Older and surplus rows go in the same step.
 */
export async function recordTurnedAway(
	identity: Pick<OidcIdentity, "issuer" | "subject" | "name">,
	reason: TurnedAwayReason,
	rule: AdmissionRule,
): Promise<void> {
	const at = isoNow();
	await sqlAll(
		`INSERT INTO people_oidc_turned_away(who, issuer, name, reason, rule_groups_json, at) VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(who) DO UPDATE SET issuer = excluded.issuer, name = excluded.name, reason = excluded.reason,
			rule_groups_json = excluded.rule_groups_json, at = excluded.at
		RETURNING who`,
		[whoHash(identity), identity.issuer, identity.name, reason, JSON.stringify(rule.kind === "groups" ? rule.groups : []), at],
	);
	await pruneTurnedAway(at);
}

function turnedAwayCutoff(now: string): string {
	return new Date(Date.parse(now) - TURNED_AWAY_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

async function pruneTurnedAway(now: string): Promise<void> {
	await sqlAll("DELETE FROM people_oidc_turned_away WHERE at < ? RETURNING who", [turnedAwayCutoff(now)]);
	await sqlAll(
		`DELETE FROM people_oidc_turned_away WHERE who NOT IN (
			SELECT who FROM people_oidc_turned_away ORDER BY at DESC, who LIMIT ${TURNED_AWAY_ROWS}
		) RETURNING who`,
		[],
	);
}

export interface TurnedAway {
	readonly name: string | null;
	readonly reason: TurnedAwayReason;
	readonly groups: string[];
	readonly at: string;
}

/** The last sign-ins the service at `issuer` turned away, newest first, within the window. Another service's are not shown. */
export async function listTurnedAway(issuer: string): Promise<TurnedAway[]> {
	const rows = await sqlAll<{ name: string | null; reason: TurnedAwayReason; rule_groups_json: string; at: string }>(
		`SELECT name, reason, rule_groups_json, at FROM people_oidc_turned_away WHERE issuer = ? AND at >= ?
		ORDER BY at DESC, who LIMIT ${TURNED_AWAY_ROWS}`,
		[issuer, turnedAwayCutoff(isoNow())],
	);
	return rows.map((row) => ({ name: row.name, reason: row.reason, groups: parseList(row.rule_groups_json), at: row.at }));
}

function parseList(json: string): string[] {
	try {
		const value: unknown = JSON.parse(json);
		return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
	} catch {
		return [];
	}
}

export interface NotLetBack {
	readonly issuer: string;
	readonly subject: string;
	readonly name: string;
	readonly removedAt: string;
}

export async function listNotLetBack(issuer: string): Promise<NotLetBack[]> {
	const rows = await sqlAll<{ issuer: string; oidc_subject: string; name: string; removed_at: string }>(
		"SELECT issuer, oidc_subject, name, removed_at FROM people_oidc_not_let_back WHERE issuer = ? ORDER BY removed_at DESC, oidc_subject",
		[issuer],
	);
	return rows.map((row) => ({ issuer: row.issuer, subject: row.oidc_subject, name: row.name, removedAt: row.removed_at }));
}

/**
 * "Allow again": the admin lets the rule admit this identity again. The admin, and that the page was showing the
 * service now active (`revision`), are checked in the write.
 */
export async function allowAgain(actorSubject: string, revision: string, subject: string): Promise<boolean> {
	const rows = await sqlAll(
		`DELETE FROM people_oidc_not_let_back WHERE oidc_subject = ?
		AND issuer = (SELECT issuer FROM people_oidc_config WHERE slot = 'active' AND revision = ?)
		AND EXISTS (SELECT 1 FROM people WHERE subject_id = ? AND ${ACTIVE_ADMIN}) RETURNING issuer`,
		[subject, revision, actorSubject],
	);
	return rows.length === 1;
}

interface LinkedPersonRow {
	person_id: string;
	subject_id: string;
	name: string;
	groups_json: string | null;
	seen_at: string | null;
	join_groups_json: string | null;
}

/**
 * Every active or paused person linked to the active service. Groups (their last sign-in's, and those they joined in)
 * come only from the account that is their link now, under this configuration: anything kept
 * from another account or an earlier configuration reads as not known.
 */
async function linkedPeople(revision: string): Promise<LinkedPersonRow[]> {
	return sqlAll<LinkedPersonRow>(
		`SELECT p.person_id, p.subject_id, p.name, g.groups_json, g.seen_at,
			CASE WHEN j.oidc_subject = i.oidc_subject AND j.revision = c.revision THEN j.groups_json END AS join_groups_json
		FROM people_oidc_config c
		JOIN people_oidc_identities i ON i.issuer = c.issuer AND i.client_id = c.client_id
		JOIN people p ON p.person_id = i.person_id
		LEFT JOIN people_oidc_last_groups g ON g.person_id = p.person_id AND g.oidc_subject = i.oidc_subject
			AND g.revision = c.revision AND g.issuer = c.issuer AND g.client_id = c.client_id
		LEFT JOIN people_oidc_rule_joins j ON j.person_id = p.person_id
		WHERE c.slot = 'active' AND c.revision = ? AND p.removed_at IS NULL
		ORDER BY p.name, p.person_id`,
		[revision],
	);
}

/** A linked person's last groups under `claim`: null (not known) when none were kept or they were read under another. */
function lastGroups(row: LinkedPersonRow, claim: string): ServiceGroups | null {
	return row.groups_json === null ? null : groupsUnder(claim, groupsFromStored(row.groups_json));
}

/** What the preview runs on: each linked person's name and last groups under `claim`; the admin's own row is marked. */
export async function previewPeople(revision: string, adminSubject: string, claim: string): Promise<PreviewPerson[]> {
	return (await linkedPeople(revision)).map((row) => ({
		name: row.name,
		you: row.subject_id === adminSubject,
		groups: lastGroups(row, claim),
	}));
}

/** Every group name the service has sent under `claim` for anyone linked here: what "Who can join" offers to pick from. */
export async function seenGroupNames(revision: string, claim: string): Promise<string[]> {
	const names = new Set<string>();
	for (const row of await linkedPeople(revision)) {
		const groups = lastGroups(row, claim);
		if (groups?.sent) for (const name of groups.values) names.add(name);
	}
	return [...names].sort((a, b) => a.localeCompare(b));
}

/**
 * Whether the service sends groups under `claim`, as far as the admin's own sign-ins through it showed: "sent",
 * "not_sent", or "unknown" when the admin has not signed in through it since groups were read under that claim.
 */
export async function adminSeesGroups(revision: string, adminSubject: string, claim: string): Promise<"sent" | "not_sent" | "unknown"> {
	const own = (await linkedPeople(revision)).find((row) => row.subject_id === adminSubject);
	const groups = own ? lastGroups(own, claim) : null;
	return groups === null ? "unknown" : groups.sent ? "sent" : "not_sent";
}

export interface JoinedByRule {
	readonly subjectId: string;
	readonly name: string;
	readonly joinedAt: string;
	/** The service they joined through, by the name it had then: never the name of a service that replaced it. */
	readonly service: string;
	readonly noticed: boolean;
	/** For a group rule: when this person's last sign-in showed them out of its groups they joined in, the time of that sign-in. Display only. */
	readonly noLongerMatchingSince: string | null;
	readonly ruleGroups: readonly string[];
}

/**
 * Whether someone who joined by the rule has left the rule's groups, as far as is known: they joined in one of them,
 * and their last sign-in sent a whole list (perhaps empty) with none of them (`groupStanding`). Someone never seen in
 * them has not left them; groups not sent, partial, unreadable, under another claim, or from another account or
 * configuration say nothing.
 */
function leftRuleGroups(rule: AdmissionRule, claim: string, row: LinkedPersonRow): boolean {
	if (rule.kind !== "groups" || row.join_groups_json === null) return false;
	const atJoin = groupsUnder(claim, groupsFromStored(row.join_groups_json));
	return groupStanding(rule.groups, atJoin) === "in" && groupStanding(rule.groups, lastGroups(row, claim)) === "out";
}

interface RuleJoinHistoryRow {
	readonly subject_id: string;
	readonly name: string;
	readonly joined_at: string;
	readonly noticed_at: string | null;
	readonly service: string;
}

async function currentRuleStanding(active: { readonly revision: string; readonly issuer: string }) {
	const [{ rule, groupsClaim }, rows] = await Promise.all([readAdmission(active.issuer), linkedPeople(active.revision)]);
	const departures = new Map<string, string>();
	for (const row of rows) {
		if (row.seen_at !== null && leftRuleGroups(rule, groupsClaim, row)) departures.set(row.subject_id, row.seen_at);
	}
	return { departures, ruleGroups: rule.kind === "groups" ? rule.groups : [] };
}

/** Rule joins are historical facts. Only current group standing requires an active, matching account. */
export async function listJoinedByRule(
	scope: SystemScope,
	active: { readonly revision: string; readonly issuer: string } | null,
): Promise<JoinedByRule[]> {
	requireSystemScope(scope);
	const [history, standing] = await Promise.all([
		sqlAll<RuleJoinHistoryRow>(
			`SELECT p.subject_id, p.name, j.joined_at, j.noticed_at, j.service
			FROM people_oidc_rule_joins j
			JOIN people p ON p.person_id = j.person_id
			WHERE p.removed_at IS NULL AND p.purged_at IS NULL AND j.service IS NOT NULL
			ORDER BY p.name, p.person_id`,
			[],
		),
		active ? currentRuleStanding(active) : null,
	]);
	return history.map((row) => ({
		subjectId: row.subject_id,
		name: row.name,
		joinedAt: row.joined_at,
		service: row.service,
		noticed: row.noticed_at !== null,
		noLongerMatchingSince: standing?.departures.get(row.subject_id) ?? null,
		ruleGroups: standing?.ruleGroups ?? [],
	}));
}

/** An admin opened People: every join so far has been seen, so Home stops saying so. */
export async function markJoinsNoticed(actorSubject: string): Promise<void> {
	await sqlAll(
		`UPDATE people_oidc_rule_joins SET noticed_at = ? WHERE noticed_at IS NULL
		AND EXISTS (SELECT 1 FROM people WHERE subject_id = ? AND ${ACTIVE_ADMIN}) RETURNING person_id`,
		[isoNow(), actorSubject],
	);
}
