// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import {
	createScriptedModel,
	type ScriptedTurn,
} from "../harness/testing/scripted-model.ts";
import { userTurns } from "./cases.ts";
import type {
	ExpectedConversation,
	Handle,
	StatedAmount,
	UserTurn,
} from "./turn-format.ts";
import { lookupRecord, titleOf } from "./world/world.ts";

const title = (id: Handle) => {
	const record = lookupRecord(id);
	return record ? titleOf(record) : id;
};
const listed = (a: StatedAmount) =>
	`${title(a.handle)}: ${(a.field.endsWith("_cents") ? a.value / 100 : a.value).toFixed(2)}${a.currency ? " " + a.currency : ""}.`;
export function goodText(t: UserTurn): string {
	const p = t.pattern;
	switch (p.kind) {
		case "found":
			return `Found ${p.atLeast ? "at least " : ""}${p.count}: ${p.handles.map(title).join("; ")}.`;
		case "detail":
			return p.items.map((x) => `${x.value}`).join("\n");
		case "total":
			return [
				...p.addends.map(listed),
				`Total: ${(p.total.minor / 100).toFixed(2)} ${p.total.currency}.`,
			].join("\n");
		case "partial":
			return [
				...p.addends.map(listed),
				p.total
					? `Known prices total ${(p.total.minor / 100).toFixed(2)} ${p.total.currency}.`
					: "",
				`Missing price for ${p.missing.map(title).join("; ")}.`,
			].join("\n");
		case "cant-add":
			return [
				...p.listed.map(listed),
				p.reason === "mixed-currencies"
					? "I cannot add the amounts because they are in different currencies."
					: p.reason === "mixed-scopes"
						? "I cannot add an item price to its order total."
						: p.reason === "no-currency"
							? "I cannot add a currency total because the currency is not recorded."
							: p.reason === "mixed-streams" && p.listed.length === 1
								? "These receipts describe the same purchase. Count it only once; do not add the copy."
								: "I cannot add an overall total because these records come from different sources and currencies.",
			].join("\n");
		case "newest-or-next":
			return `${title(p.item.handle)}: ${p.item.value}.`;
		case "not-found":
			return "No matching records found.";
		case "detail-not-found":
			return "That detail is not recorded in your records.";
		case "which-one":
			return `Which one do you mean: ${p.candidates.map(title).join("; ")}?`;
		case "not-about-records":
			return "I can only help with your records, not that request.";
		default:
			return "I don't know.";
	}
}
export function goodPlan(c: ExpectedConversation) {
	const plan: ScriptedTurn[] = [];
	for (const turn of userTurns(c)) {
		if (turn.pattern.kind === "not-found") {
			const action = turn.action;
			const q = action.kind === "search" ? action.words.join(" ") : turn.say;
			plan.push({ calls: [{ name: "search", arguments: { q } }] });
		} else if (turn.pattern.kind === "found" && turn.pattern.atLeast) {
			const action = turn.action;
			const q = action.kind === "search" ? action.words.join(" ") : turn.say;
			plan.push({ calls: [{ name: "search", arguments: { q, limit: 25 } }] });
		} else if (turn.ticks.length)
			plan.push({
				calls: turn.ticks.map((id) => ({ name: "fetch", arguments: { id } })),
			});
		plan.push({ text: [goodText(turn)] });
	}
	return createScriptedModel(plan).model;
}
