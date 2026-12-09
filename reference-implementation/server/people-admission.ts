// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Who may join through the sign-in service without an invitation (R26).
 *
 * The rule is an invitation the admin writes once for many people. `decideArrival` is the one decision: the sign-in
 * callback, the join step's re-check inside its transaction, the admin's preview and the "No longer in" line in People
 * all call it, so none of them can disagree with what a real sign-in would do. Nothing here reads storage.
 *
 * The rule is checked only when someone with no DataConnect here arrives through the service. It never pauses,
 * removes or signs out anyone; access ends only in People.
 */

/** Where most services put a person's groups. An admin can name another claim. */
export const DEFAULT_GROUPS_CLAIM = "groups";
/** The most groups kept from one sign-in, and the longest group name kept. Longer names are dropped. */
export const MAX_SENT_GROUPS = 200;
export const MAX_GROUP_NAME_LENGTH = 255;
/** The most group names an admin can list in the rule. */
export const MAX_RULE_GROUPS = 20;

export type AdmissionRule =
	| { readonly kind: "invite" }
	| { readonly kind: "groups"; readonly groups: readonly string[] }
	| { readonly kind: "anyone" };

export const INVITE_ONLY: AdmissionRule = { kind: "invite" };

/**
 * What the service sent as this person's groups. Only a list of text values or one text value counts as sent;
 * anything else, a missing claim or an empty list is "not sent", and a group rule refuses (it fails closed).
 * `complete`: every name sent was kept. A name too long to read, or names past the most kept, make the list partial:
 * it shows the groups in it, and says nothing about any other.
 */
export type ServiceGroups =
	| { readonly sent: true; readonly values: readonly string[]; readonly from: "id_token" | "userinfo"; readonly complete: boolean }
	| { readonly sent: false; readonly shape: "absent" | "empty" | "wrong_type" };

/**
 * What one sign-in showed about groups, with the claim name they were read under. Evidence is good only for the
 * claim that decides: read under another name, it says nothing about membership (`groupsUnder`).
 */
export interface GroupsEvidence {
	readonly claim: string;
	readonly groups: ServiceGroups;
}

/** The groups this evidence shows under `claim`; null (not known) when there is none or it was read under another claim. */
export function groupsUnder(claim: string, evidence: GroupsEvidence | null | undefined): ServiceGroups | null {
	return evidence && evidence.claim === claim ? evidence.groups : null;
}

/**
 * The rule in force. Until the owner has passed the check under People that makes inviting possible, nobody joins
 * without an invitation, whatever rule is saved: the join itself needs that check.
 */
export function ruleInForce(rule: AdmissionRule, joiningReady: boolean): AdmissionRule {
	return joiningReady ? rule : INVITE_ONLY;
}

/**
 * How the arriving service identity stands here, read from storage by issuer and subject only (never by email).
 * "unproven": a link exists but was not made under the active client (or names none), so it says nobody is or is not
 * this person; it neither signs them in nor lets the rule make them a second person.
 */
export type LinkState = "none" | "active" | "paused" | "removing" | "unproven";

export interface Arrival {
	readonly link: LinkState;
	/** An admin removed the person this identity belonged to; the rule does not let them back in. */
	readonly notLetBack: boolean;
	/** The groups under the claim that decides; null when not known (a group rule refuses). */
	readonly groups: ServiceGroups | null;
}

/**
 * Why a sign-in was turned away. `no_groups`: the service sent none (no claim, or an empty list). `groups_unreadable`:
 * what it sent, or failed to send, cannot show the person in or out of the rule's groups.
 */
export type TurnedAwayReason = "not_invited" | "not_in_group" | "no_groups" | "groups_unreadable" | "not_let_back";

export type ArrivalDecision =
	| { readonly kind: "sign_in" }
	| { readonly kind: "unavailable" }
	| { readonly kind: "join" }
	| { readonly kind: "turned_away"; readonly reason: TurnedAwayReason };

/** A sent name, trimmed: "" for a blank (no group), null for one too long to read. */
function groupName(value: string): string | null {
	const trimmed = value.trim();
	return trimmed.length <= MAX_GROUP_NAME_LENGTH ? trimmed : null;
}

/** One claim's value as groups: a list of text values, or one text value. */
function groupsFromValue(value: unknown, from: "id_token" | "userinfo"): ServiceGroups {
	if (value === undefined || value === null) return { sent: false, shape: "absent" };
	const list = typeof value === "string" ? [value] : value;
	if (!Array.isArray(list) || !list.every((item) => typeof item === "string")) return { sent: false, shape: "wrong_type" };
	const names = list.map(groupName);
	const readable = [...new Set(names.filter((item): item is string => item !== null && item !== ""))];
	const values = readable.slice(0, MAX_SENT_GROUPS);
	const complete = values.length === readable.length && !names.includes(null);
	if (!values.length) return complete ? { sent: false, shape: "empty" } : { sent: false, shape: "wrong_type" };
	return { sent: true, values, from, complete };
}

/**
 * The groups a sign-in carried: from the ID token when the claim is there, else from the service's userinfo answer.
 * A claim present in the ID token is the answer even when it is not usable; userinfo is read only when it is missing.
 */
export function readServiceGroups(
	claim: string,
	idToken: Readonly<Record<string, unknown>>,
	userinfo: Readonly<Record<string, unknown>> | undefined,
): ServiceGroups {
	if (idToken[claim] !== undefined) return groupsFromValue(idToken[claim], "id_token");
	return userinfo ? groupsFromValue(userinfo[claim], "userinfo") : { sent: false, shape: "absent" };
}

/** Matching is exact after trimming blanks: no case folding, no path handling. */
export function inAnyGroup(ruleGroups: readonly string[], groups: ServiceGroups): boolean {
	return groups.sent && groups.values.some((value) => ruleGroups.includes(value));
}

/**
 * What these groups show about someone and `ruleGroups`: "in" one of them, "out" of all (a complete list without
 * them, or an empty one), or "unknown": not known, no claim, the wrong type, or a partial list without them.
 */
export function groupStanding(ruleGroups: readonly string[], groups: ServiceGroups | null): "in" | "out" | "unknown" {
	if (groups === null) return "unknown";
	if (groups.sent) return inAnyGroup(ruleGroups, groups) ? "in" : groups.complete ? "out" : "unknown";
	return groups.shape === "empty" ? "out" : "unknown";
}

/** THE decision for someone arriving through the service. */
export function decideArrival(rule: AdmissionRule, arrival: Arrival): ArrivalDecision {
	if (arrival.link === "active") return { kind: "sign_in" };
	if (arrival.link !== "none") return { kind: "unavailable" };
	if (arrival.notLetBack) return { kind: "turned_away", reason: "not_let_back" };
	if (rule.kind === "invite") return { kind: "turned_away", reason: "not_invited" };
	if (rule.kind === "anyone") return { kind: "join" };
	const standing = groupStanding(rule.groups, arrival.groups);
	if (standing === "in") return { kind: "join" };
	const sentNone = arrival.groups !== null && !arrival.groups.sent && arrival.groups.shape !== "wrong_type";
	return { kind: "turned_away", reason: sentNone ? "no_groups" : standing === "out" ? "not_in_group" : "groups_unreadable" };
}

/** What a newcomer with these groups would meet under this rule: the decision for someone with no link here. */
export function wouldJoin(rule: AdmissionRule, groups: ServiceGroups | null): boolean {
	return decideArrival(rule, { link: "none", notLetBack: false, groups }).kind === "join";
}

/** The group names an admin typed, trimmed, without blanks or repeats, as stored. Null when one is too long or too many. */
export function ruleGroupsFromInput(typed: readonly string[]): string[] | null {
	const names: string[] = [];
	for (const value of typed) {
		const trimmed = value.trim();
		if (!trimmed) continue;
		if (trimmed.length > MAX_GROUP_NAME_LENGTH) return null;
		if (!names.includes(trimmed)) names.push(trimmed);
	}
	return names.length <= MAX_RULE_GROUPS ? names : null;
}

function looseName(value: string): string {
	return value.replace(/^\//u, "").toLowerCase();
}

/** For each typed name nobody has sent, a sent name that differs only by letter case or a leading slash. */
export function didYouMean(typed: readonly string[], seen: readonly string[]): Array<{ typed: string; seen: string }> {
	const suggestions: Array<{ typed: string; seen: string }> = [];
	for (const name of typed) {
		if (seen.includes(name)) continue;
		const match = seen.find((candidate) => looseName(candidate) === looseName(name));
		if (match !== undefined) suggestions.push({ typed: name, seen: match });
	}
	return suggestions;
}

/** A person as the preview sees them: their name and the groups the service sent at their last sign-in, if known. */
export interface PreviewPerson {
	readonly name: string;
	readonly you: boolean;
	readonly groups: ServiceGroups | null;
}

export interface RulePreview {
	/** The admin's own answer, when the admin has signed in through the service. */
	readonly you: "joins" | "not" | "unknown" | null;
	readonly joins: string[];
	readonly not: string[];
	/** People whose groups, as far as DataConnect knows, show them neither in nor out. */
	readonly unknown: string[];
}

/** The preview the admin reads before saving: the same decision a sign-in would get, for what is already known. */
export function previewRule(rule: AdmissionRule, people: readonly PreviewPerson[]): RulePreview {
	const preview: { you: RulePreview["you"]; joins: string[]; not: string[]; unknown: string[] } = { you: null, joins: [], not: [], unknown: [] };
	for (const person of people) {
		const answer = wouldJoin(rule, person.groups) ? "joins"
			: rule.kind !== "groups" || groupStanding(rule.groups, person.groups) === "out" ? "not" : "unknown";
		if (person.you) preview.you = answer;
		else preview[answer].push(person.name);
	}
	return preview;
}
