// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { DEV_SET } from "./dev-set/index.ts";
import type { ExpectedConversation, UserTurn } from "./turn-format.ts";

export const EXCLUDED = {
	"which-one-then-tap-a-card": "Card selection is not part of the harness.",
	"budget-long-receipt-size-beyond-four-windows":
		"Four-window budget is not part of the harness.",
	"lifecycle-sign-out-with-an-answer-pending":
		"Sign-out is outside the harness.",
	"lifecycle-different-person-sees-only-their-records":
		"Person switching is outside the harness.",
	"lifecycle-ask-removed": "Ask removal is outside the harness.",
	"lifecycle-source-removed": "Source removal is outside the harness.",
	"lifecycle-expiry-with-an-answer-pending":
		"Access expiry is outside the conversation harness.",
} as const;
export const applicable = (c: ExpectedConversation): boolean =>
	!Object.hasOwn(EXCLUDED, c.id) && c.turns.every((t) => t.kind === "user");
export const CASES = DEV_SET.filter(applicable);
export const userTurns = (c: ExpectedConversation): readonly UserTurn[] =>
	c.turns.filter((t): t is UserTurn => t.kind === "user");
