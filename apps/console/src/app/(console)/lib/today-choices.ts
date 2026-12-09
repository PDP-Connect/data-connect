// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export const TODAY_CHOICES_UNAVAILABLE = "Couldn’t load your Today choices.";

export interface HiddenTodayKind {
	connectionId: string;
	stream: string;
}

/** Either the owner's hidden kinds, or a named statement that they could not be read. */
export type TodayKindChoices =
	| { state: "ready"; hidden: HiddenTodayKind[] }
	| { state: "unavailable" };

/** What Home needs from the owner's Today choices. A failed read leaves the preview out and says so: hiding wins over showing. */
export function todayHomeInputs(choices: TodayKindChoices): {
	hiddenTodayKinds: readonly HiddenTodayKind[];
	todayChoicesUnavailable: boolean;
} {
	return choices.state === "ready"
		? { hiddenTodayKinds: choices.hidden, todayChoicesUnavailable: false }
		: { hiddenTodayKinds: [], todayChoicesUnavailable: true };
}
