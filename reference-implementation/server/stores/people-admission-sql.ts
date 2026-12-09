// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The reads every admission decision is made from, shared by the sign-in callback (outside a transaction) and the
 * join step (inside its transaction), so both read the same facts the same way. Matching is by the service's
 * address and the person's ID there only (R26 item 14).
 */

import {
	type AdmissionRule,
	type Arrival,
	DEFAULT_GROUPS_CLAIM,
	type GroupsEvidence,
	INVITE_ONLY,
	type LinkState,
	MAX_SENT_GROUPS,
	type ServiceGroups,
} from "../people-admission.ts";

export interface AdmissionRow {
	issuer: string;
	rule: string;
	groups_json: string;
	groups_claim: string;
}

/** The stored rule for the service at `issuer`. The rule row of another address reads as invite-only. */
export const ADMISSION_SQL = "SELECT issuer, rule, groups_json, groups_claim FROM people_oidc_admission WHERE singleton = 1 AND issuer = ?";

function textList(json: string): string[] {
	try {
		const value: unknown = JSON.parse(json);
		return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
	} catch {
		return [];
	}
}

export function admissionFromRow(row: AdmissionRow | undefined): { rule: AdmissionRule; groupsClaim: string } {
	if (!row) return { rule: INVITE_ONLY, groupsClaim: DEFAULT_GROUPS_CLAIM };
	const groupsClaim = row.groups_claim || DEFAULT_GROUPS_CLAIM;
	if (row.rule === "anyone") return { rule: { kind: "anyone" }, groupsClaim };
	if (row.rule === "groups") {
		const groups = textList(row.groups_json);
		// A group rule with no names would match nobody; it reads as what it is, invite-only.
		return { rule: groups.length ? { kind: "groups", groups } : INVITE_ONLY, groupsClaim };
	}
	return { rule: INVITE_ONLY, groupsClaim };
}

/**
 * Every link for this identity at this address, with whether it was made under the active client. A link with no
 * client, or another client's, is unproven: it is never current and never ignored.
 */
export const ARRIVAL_LINK_SQL = `SELECT (i.client_id IS NOT NULL AND i.client_id = c.client_id) AS current, p.removed_at, p.paused_at
	FROM people_oidc_identities i JOIN people p ON p.person_id = i.person_id
	LEFT JOIN people_oidc_config c ON c.slot = 'active' AND c.revision = ? AND c.issuer = i.issuer
	WHERE i.issuer = ? AND i.oidc_subject = ?`;

export interface ArrivalLinkRow {
	current: number | boolean | null;
	removed_at: number | string | null;
	paused_at: number | string | null;
}

export const NOT_LET_BACK_SQL = "SELECT 1 AS hit FROM people_oidc_not_let_back WHERE issuer = ? AND oidc_subject = ?";

export function linkStateFromRows(rows: readonly ArrivalLinkRow[]): LinkState {
	const [link] = rows;
	if (!link) return "none";
	if (!link.current) return "unproven";
	if (link.removed_at !== null) return "removing";
	return link.paused_at !== null ? "paused" : "active";
}

/** Whether the owner has passed the check under People that lets anyone new in (`ruleInForce`). */
export const JOINING_READY_SQL = "SELECT 1 AS hit FROM people_install_state WHERE inviting_allowed_at IS NOT NULL";

/** The facts the decision runs on. `groups` must already be checked against the deciding claim (`groupsUnder`). */
export function arrivalFromRows(
	links: readonly ArrivalLinkRow[],
	notLetBack: readonly unknown[],
	groups: ServiceGroups | null,
): Arrival {
	return { link: linkStateFromRows(links), notLetBack: notLetBack.length > 0, groups };
}

/**
 * The groups as stored with a person's link: what the service sent, already capped by `readServiceGroups`, and the
 * claim name it was read under.
 */
export function storedGroups({ claim, groups }: GroupsEvidence): string {
	return JSON.stringify({
		claim,
		groups: groups.sent
			? { sent: true, values: groups.values.slice(0, MAX_SENT_GROUPS), from: groups.from, complete: groups.complete && groups.values.length <= MAX_SENT_GROUPS }
			: groups,
	});
}

/** Stored groups as evidence. Anything without a claim name or in another shape is not evidence (null: not known). */
export function groupsFromStored(json: string): GroupsEvidence | null {
	try {
		const stored = JSON.parse(json) as { claim?: unknown; groups?: unknown };
		if (typeof stored.claim !== "string" || typeof stored.groups !== "object" || stored.groups === null) return null;
		const value = stored.groups as { sent?: unknown; values?: unknown; from?: unknown; shape?: unknown; complete?: unknown };
		if (value.sent === true && Array.isArray(value.values) && value.values.every((item) => typeof item === "string") &&
			typeof value.complete === "boolean") {
			const from = value.from === "userinfo" ? "userinfo" : "id_token";
			const complete = value.complete && value.values.length <= MAX_SENT_GROUPS;
			return { claim: stored.claim, groups: { sent: true, values: value.values.slice(0, MAX_SENT_GROUPS), from, complete } };
		}
		if (value.sent === false && (value.shape === "absent" || value.shape === "empty" || value.shape === "wrong_type")) {
			return { claim: stored.claim, groups: { sent: false, shape: value.shape } };
		}
		return null;
	} catch {
		return null;
	}
}

/**
 * Keep the groups one sign-in carried for a person, with where they came from: the service account (subject) that
 * signed in, and the configuration at `revision` that ran it (its address and client). They are read back only while
 * that account is the person's link under that same configuration (`linkedPeople`): a switched account or a new
 * configuration starts with nothing known. Parameters: person_id, oidc_subject, groups_json, seen_at, revision, issuer.
 */
export const UPSERT_LAST_GROUPS_SQL = `INSERT INTO people_oidc_last_groups(person_id, issuer, client_id, oidc_subject, revision, groups_json, seen_at)
	SELECT ?, c.issuer, c.client_id, ?, c.revision, ?, ? FROM people_oidc_config c WHERE c.slot = 'active' AND c.revision = ? AND c.issuer = ? LIMIT 1
	ON CONFLICT(person_id) DO UPDATE SET issuer = excluded.issuer, client_id = excluded.client_id, oidc_subject = excluded.oidc_subject,
		revision = excluded.revision, groups_json = excluded.groups_json, seen_at = excluded.seen_at`;

/**
 * The same, only through the link the sign-in proved: the service identity (subject) is this person's, under the
 * active client (or a link not yet stamped with one). Parameters as above, then oidc_subject and person_id again.
 */
export const UPSERT_LINKED_LAST_GROUPS_SQL = UPSERT_LAST_GROUPS_SQL.replace(
	"WHERE c.slot = 'active' AND c.revision = ? AND c.issuer = ? LIMIT 1",
	`WHERE c.slot = 'active' AND c.revision = ? AND c.issuer = ? AND EXISTS (
		SELECT 1 FROM people_oidc_identities i WHERE i.issuer = c.issuer AND i.oidc_subject = ? AND i.person_id = ?
			AND (i.client_id = c.client_id OR i.client_id IS NULL)
	) LIMIT 1`,
);

/** An instant on the server's clock, as an ISO 8601 UTC string. */
export function isoNow(): string {
	return new Date().toISOString();
}
