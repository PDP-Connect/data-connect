// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The words of "Who can join" (R26), written once: the console's settings page and People read them from here, and
 * the decision table test checks them beside each outcome. `service` is the name on the sign-in button.
 */

import type { RulePreview, TurnedAwayReason } from "./people-admission.ts";

export const WHO_CAN_JOIN = {
	heading: "Who can join",
	inviteOnly: "Only people I invite",
	inGroup: (service: string) => `People in a group at ${service}`,
	anyone: (service: string) => `Anyone ${service} lets in`,
	anyoneWarning: (service: string) =>
		`Everyone who can sign in to ${service} can join, unless you limit DataConnect to certain people in ${service} itself.`,
	anyoneConfirm: (service: string) => `Let anyone from ${service} join`,
	groupsUnavailable: (service: string) => `${service} sent no groups DataConnect could read when you last signed in with it.`,
	groupsUnknown: (service: string) => `Sign out, then sign in with ${service} once, to check whether it sends groups.`,
	claimChanged: (service: string) =>
		`Save this claim name, then sign out and sign in with ${service} once, to check that it sends groups under it.`,
	notReady:
		"Nobody can join without an invitation yet. First, in People, press Invite someone and finish the check that everything here is yours.",
	groupNames: "Group names",
	groupNamesHelp: "A newcomer in any of these groups can join. Names must match exactly.",
	seenGroups: (service: string) => `Groups ${service} has sent:`,
	didYouMean: (seen: string) => `Did you mean ${seen}?`,
	claimName: "Name of the groups claim",
	claimNameHelp: (service: string) => `Change this only if ${service} sends groups under another name.`,
	standing: "People who already have a DataConnect here keep it. To end someone’s access, pause or remove them in People.",
	save: "Save",
	saved: "Saved.",
	turnedAwayHeading: "Turned away recently",
	turnedAwayEmpty: "Nobody in the last 7 days.",
	notLetBackHeading: "Not let back in",
	allowAgain: "Allow again",
	someone: "Someone",
} as const;

/** "family", "family or friends", "family, friends or work". */
export function groupList(groups: readonly string[]): string {
	if (groups.length <= 1) return groups[0] ?? "";
	return `${groups.slice(0, -1).join(", ")} or ${groups[groups.length - 1]}`;
}

function nameList(names: readonly string[]): string {
	if (names.length <= 1) return names[0] ?? "";
	return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** Why a sign-in was not let in, in words: "not in family", "Pocket sent no groups". */
export function turnedAwayWords(reason: TurnedAwayReason, ruleGroups: readonly string[], service: string): string {
	switch (reason) {
		case "not_invited":
			return "not invited";
		case "not_in_group":
			return `not in ${groupList(ruleGroups)}`;
		case "no_groups":
			return `${service} sent no groups`;
		case "groups_unreadable":
			return `couldn’t read ${service}’s groups`;
		case "not_let_back":
			return "removed from People";
	}
}

/** The preview under the choices, before saving: "Maya and Sam are in family. Alex is not." */
export function previewWords(
	rule: { kind: "invite" } | { kind: "anyone" } | { kind: "groups"; groups: readonly string[] },
	preview: RulePreview,
	service: string,
): string[] {
	if (rule.kind === "invite") return [];
	if (rule.kind === "anyone") return [`Everyone who can sign in to ${service} can join.`];
	const groups = groupList(rule.groups);
	const lines: string[] = [];
	if (preview.you === "joins") lines.push(`You are in ${groups}.`);
	if (preview.you === "not") lines.push(`You are not in ${groups}.`);
	if (preview.joins.length) lines.push(`${nameList(preview.joins)} ${preview.joins.length === 1 ? "is" : "are"} in ${groups}.`);
	if (preview.not.length) {
		const verb = preview.not.length === 1 ? "is" : "are";
		lines.push(preview.joins.length ? `${nameList(preview.not)} ${verb} not.` : `${nameList(preview.not)} ${verb} not in ${groups}.`);
	}
	if (preview.unknown.length) {
		lines.push(`DataConnect can’t tell yet whether ${nameList(preview.unknown)} ${preview.unknown.length === 1 ? "is" : "are"} in ${groups}.`);
	}
	return lines;
}

/** People row lines (R26 items 7 and 12). `date` is already in the one date style. */
export const joinedThrough = (service: string, date: string) => `Joined through ${service} on ${date}`;
export const noLongerIn = (groups: readonly string[], date: string) => `No longer in ${groupList(groups)} (as of ${date})`;
/** Added to the Remove confirmation for someone who signs in through the service (R26 item 13). */
export const removeKeepsOut = (service: string) => `They can’t join again through ${service} unless you invite them or press ${WHO_CAN_JOIN.allowAgain} in ${WHO_CAN_JOIN.heading}.`;
