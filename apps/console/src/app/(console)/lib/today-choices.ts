// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export interface HiddenTodayKind {
	connectionId: string;
	stream: string;
}

/** Either the owner's hidden kinds, or a named statement that they could not be read. */
export type TodayKindChoices =
	| { state: "ready"; hidden: HiddenTodayKind[] }
	| { state: "unavailable" };

/** What Home needs from the owner's choices of what it shows. A failed read leaves the preview out and says so: hiding wins over showing. */
export function todayHomeInputs(choices: TodayKindChoices): {
	hiddenTodayKinds: readonly HiddenTodayKind[];
	todayChoicesUnavailable: boolean;
} {
	return choices.state === "ready"
		? { hiddenTodayKinds: choices.hidden, todayChoicesUnavailable: false }
		: { hiddenTodayKinds: [], todayChoicesUnavailable: true };
}
