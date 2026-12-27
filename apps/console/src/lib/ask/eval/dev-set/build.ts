// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Small constructors that keep the development set readable. They carry no logic beyond filling in the format. */

import type {
	ChipState,
	Coverage,
	ExpectedAction,
	ExpectedConversation,
	ExpectedTurn,
	Handle,
	LifecycleEvent,
	LifecycleMessage,
	PickTurn,
	SentencePattern,
	StatedAmount,
	UserTurn,
} from "../turn-format.ts";
import { CLEARED_ITEMS } from "../turn-format.ts";
import { handleOf, NOW } from "../world/world.ts";

// Pat's records
export const pHearthItem = (id: string): Handle =>
	handleOf("pat-hearth-items", "items", id);
export const pHearthOrder = (id: string): Handle =>
	handleOf("pat-hearth-orders", "orders", id);
export const pNordlicht = (id: string): Handle =>
	handleOf("pat-nordlicht-items", "items", id);
export const pMail = (id: string): Handle =>
	handleOf("pat-mailbox", "messages", id);
export const pEvent = (id: string): Handle =>
	handleOf("pat-calendar", "events", id);
export const PAT_SOURCES = [
	"pat-hearth-orders",
	"pat-hearth-items",
	"pat-nordlicht-items",
	"pat-mailbox",
	"pat-calendar",
];
// Quinn's records
export const qMaple = (id: string): Handle =>
	handleOf("quinn-maple-items", "items", id);
export const qDelivery = (id: string): Handle =>
	handleOf("quinn-dockside", "deliveries", id);
export const qMail = (id: string): Handle =>
	handleOf("quinn-mailbox", "messages", id);
export const qEvent = (id: string): Handle =>
	handleOf("quinn-calendar", "events", id);
export const QUINN_SOURCES = [
	"quinn-maple-items",
	"quinn-dockside",
	"quinn-mailbox",
	"quinn-calendar",
];

export const NONE: ChipState = { kind: "none" };
export const chip = (...handles: Handle[]): ChipState => ({
	handles,
	kind: "set",
});

export const search = (
	words: string[],
	want: "list" | "newest" | "next" | "count" | "total" = "list",
): ExpectedAction => ({
	kind: "search",
	want,
	words,
});
export const newSubject = (
	words: string[],
	want: "list" | "newest" | "next" | "count" | "total" = "list",
): ExpectedAction => ({
	kind: "new-subject",
	search: { want, words },
});
export const about = (
	want: "detail" | "total" | "count" | "newest",
	words?: string[],
): ExpectedAction =>
	words
		? { kind: "about-selection", want, words }
		: { kind: "about-selection", want };
export const WHICH_ONE: ExpectedAction = { kind: "which-one" };
export const OFF_TOPIC: ExpectedAction = { kind: "not-about-records" };

export const found = (handles: Handle[], atLeast = false): SentencePattern =>
	atLeast
		? { atLeast: true, count: handles.length, handles, kind: "found" }
		: { count: handles.length, handles, kind: "found" };
export const amount = (
	handle: Handle,
	field: string,
	value: number,
	currency: string | null,
): StatedAmount => ({
	currency,
	field,
	handle,
	value,
});

interface TurnExtras {
	readonly coverage?: Coverage;
	readonly field?: string | null;
}

export const say = (
	words: string,
	action: ExpectedAction,
	ticks: Handle[],
	pattern: SentencePattern,
	chipAfter: ChipState,
	extras: TurnExtras = {},
): UserTurn => ({
	action,
	chip: chipAfter,
	kind: "user",
	pattern,
	say: words,
	ticks,
	...extras,
});

export const pick = (
	handle: Handle,
	pattern: SentencePattern,
	chipAfter: ChipState,
): PickTurn => ({
	chip: chipAfter,
	handle,
	kind: "pick",
	pattern,
});

export const lifecycle = (
	event: LifecycleEvent,
	message: LifecycleMessage,
	extra: { inFlight?: string; person?: string; source?: string } = {},
): ExpectedTurn => ({
	event,
	expect: {
		cleared: [...CLEARED_ITEMS],
		lateResultsDiscarded: true,
		message,
		stoppedWork: true,
	},
	kind: "lifecycle",
	...extra,
});

export const conversation = (
	category: string,
	id: string,
	person: string,
	...turns: ExpectedTurn[]
): ExpectedConversation => ({ category, id, now: NOW, person, turns });
