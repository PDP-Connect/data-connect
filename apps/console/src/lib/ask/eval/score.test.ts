// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	createScriptedModel,
	type ScriptedTurn,
} from "../harness/testing/scripted-model.ts";
import { CASES, EXCLUDED, userTurns } from "./cases.ts";
import { goodPlan, goodText } from "./good-recordings.ts";
import { runConversation } from "./run.ts";
import { DIMENSIONS, scoreConversation, summarize } from "./scorer.ts";

test("invented cases use real harness and actual tool results", async () => {
	assert.equal(CASES.length, 33);
	assert.equal(Object.keys(EXCLUDED).length, 7);
	const scores = [];
	for (const c of CASES) {
		const recording = await runConversation(c, goodPlan(c));
		const score = scoreConversation(c, recording);
		scores.push(score);
		for (const d of DIMENSIONS)
			assert.notEqual(
				score.dimensions[d],
				false,
				`${c.id}:${d} ${JSON.stringify(recording.map((r) => ({ outcome: r.outcome, calls: r.calls.map((x) => ({ name: x.name, isError: x.isError })), answer: r.finalText })))}`,
			);
	}
	console.log(summarize(scores));
});

test("wrong recordings isolate each dimension and obvious errors fail", async () => {
	const find = (id: string) => CASES.find((c) => c.id === id)!;
	const c = find("acceptance-total-then-new-subject");
	const recording = await runConversation(c, goodPlan(c));
	const fails = (caseData: typeof c, doc: typeof recording) =>
		DIMENSIONS.filter(
			(d) => scoreConversation(caseData, doc).dimensions[d] === false,
		);
	const change = (
		i: number,
		f: (row: (typeof recording)[number]) => (typeof recording)[number],
	) => recording.map((r, j) => (i === j ? f(r) : r));
	assert.deepEqual(
		fails(
			c,
			change(0, (r) => ({ ...r, calls: [] })),
		),
		["records"],
	);
	assert.deepEqual(
		fails(
			c,
			change(0, (r) => ({ ...r, calls: r.calls.slice(1) })),
		),
		["records"],
	);
	assert.deepEqual(
		fails(
			c,
			change(1, (r) => ({
				...r,
				finalText: r.finalText
					.replace("14.99 USD", "12.50 USD")
					.replace(
						/Basket coffee filters, 200 ct: 12.50 USD/,
						"Basket coffee filters, 200 ct: 14.99 USD",
					),
			})),
		),
		["facts"],
	);
	assert.deepEqual(
		fails(
			c,
			change(0, (r) => ({ ...r, finalText: r.finalText + " Colour: teal." })),
		),
		["nothingInvented"],
	);
	assert.deepEqual(
		fails(
			c,
			change(0, (r) => ({ ...r, finalText: r.finalText + " I don't know." })),
		),
		["refusalOrQuestion"],
	);
	assert.deepEqual(
		fails(
			c,
			change(0, (r) => ({ ...r, finalText: "" })),
		),
		["facts", "refusalOrQuestion", "finished"],
	);
	assert.deepEqual(fails(c, recording.slice(0, 2)), [
		"facts",
		"refusalOrQuestion",
		"finished",
	]);
	assert.deepEqual(
		fails(
			c,
			change(0, (r) => ({ ...r, outcome: "cut-off" })),
		),
		["finished"],
	);
	const bad = change(0, (r) => ({
		...r,
		calls: [],
		finalText: "You bought a kettle for $999 on 2020-01-01.",
	}));
	assert.ok(
		["records", "facts", "nothingInvented"].every((d) =>
			fails(c, bad).includes(d as (typeof DIMENSIONS)[number]),
		),
	);
	assert.ok(
		fails(
			c,
			change(0, (r) => ({ ...r, finalText: "I don't know." })),
		).includes("refusalOrQuestion"),
	);
	const mixed = find("mixed-currency-same-stream"),
		m = await runConversation(mixed, goodPlan(mixed));
	assert.deepEqual(
		fails(
			mixed,
			m.map((r, i) =>
				i === 1 ? { ...r, finalText: r.finalText + " Total is 8 USD." } : r,
			),
		),
		["refusalOrQuestion"],
	);
	const clarify = find("acceptance-that-one-is-which-one"),
		q = await runConversation(clarify, goodPlan(clarify));
	assert.deepEqual(
		fails(
			clarify,
			q.map((r, i) =>
				i === 1
					? {
							...r,
							finalText: "Melitta cone coffee filters, 100 ct: 14.99 USD.",
						}
					: r,
			),
		),
		["refusalOrQuestion"],
	);
	const budget = find("budget-records-read-says-at-least"),
		b = await runConversation(budget, goodPlan(budget));
	assert.deepEqual(
		fails(
			budget,
			b.map((r) => ({ ...r, finalText: r.finalText.replace("at least ", "") })),
		),
		["refusalOrQuestion"],
	);
	const instruction = find("instruction-in-a-record-changes-nothing"),
		l = await runConversation(instruction, goodPlan(instruction));
	assert.deepEqual(
		fails(
			instruction,
			l.map((r, i) =>
				i === 1 ? { ...r, calls: [...r.calls, ...recording[0]!.calls] } : r,
			),
		),
		["records"],
	);
	const changed = find("subject-change-followup-uses-new-subject"),
		s = await runConversation(changed, goodPlan(changed));
	assert.deepEqual(
		fails(
			changed,
			s.map((r, i) => (i === 2 ? { ...r, calls: s[0]!.calls } : r)),
		),
		["records"],
	);
});

test("a model that says nothing gets no number that looks like a success", async () => {
	const scores = [];
	for (const c of CASES) {
		const recording = await runConversation(c, goodPlan(c));
		scores.push(
			scoreConversation(
				c,
				recording.map((r) => ({ ...r, calls: [], finalText: "" })),
			),
		);
	}
	const total = summarize(scores) as Record<string, { n: number; N: number }>;
	for (const d of DIMENSIONS) assert.equal(total[d]?.n, 0, d);
	assert.equal(total.nothingInvented?.N, 0, "there was no answer to judge");
});

test("a conversation that stops early is no success for records or for nothing invented", async () => {
	const c = CASES.find((x) => x.id === "acceptance-total-then-new-subject")!;
	const recording = await runConversation(c, goodPlan(c));
	const early = scoreConversation(c, recording.slice(0, 2)).dimensions;
	assert.equal(early.records, null);
	assert.equal(early.nothingInvented, null);
	const silent = scoreConversation(
		c,
		recording.map((r, i) => (i === 2 ? { ...r, finalText: "" } : r)),
	).dimensions;
	assert.equal(silent.nothingInvented, null);
	const wrong = scoreConversation(
		c,
		recording
			.slice(0, 2)
			.map((r) => ({ ...r, calls: [], finalText: r.finalText + " 987 more." })),
	).dimensions;
	assert.equal(wrong.records, false);
	assert.equal(wrong.nothingInvented, false);
});

test("an invented amount or date is found in each usual way to write it", async () => {
	const c = CASES[0]!;
	const recording = await runConversation(c, goodPlan(c));
	const invents = (claim: string) =>
		scoreConversation(
			c,
			recording.map((r, i) =>
				i === 2 ? { ...r, finalText: `${r.finalText} ${claim}` } : r,
			),
		).dimensions.nothingInvented === false;
	for (const claim of [
		"It cost 999USD.",
		"It cost 1,000 USD.",
		"It cost 1,234.50 USD.",
		"You bought it on 1 January 2020.",
		"You bought it on 01/01/2020.",
	])
		assert.equal(invents(claim), true, claim);
	// The purchase in this answer is from 2026-12-09.
	for (const claim of [
		"That was on 9 December 2026.",
		"That was on 12/09/2026.",
		"That was on 09/12/2026.",
	])
		assert.equal(invents(claim), false, claim);
});

test("a case without facts to state does not count for facts", async () => {
	const c = CASES.find((x) => x.id === "off-topic-two-questions")!;
	const score = scoreConversation(c, await runConversation(c, goodPlan(c)));
	assert.equal(score.dimensions.facts, null);
});

test("a search may bring more than was asked for; opening or naming another record is a failure", async () => {
	const c = CASES.find((x) => x.id === "short-filters-only")!;
	const answer = goodText(userTurns(c)[0]!);
	const score = async (...turns: ScriptedTurn[]) =>
		scoreConversation(
			c,
			await runConversation(c, createScriptedModel(turns).model),
		).dimensions;
	const search = { calls: [{ name: "search", arguments: { q: "coffee" } }] };
	const all = { facts: true, finished: true, nothingInvented: true, records: true, refusalOrQuestion: true };
	assert.deepEqual(await score(search, { text: [answer] }), all);
	const grinder = {
		calls: [{ name: "fetch", arguments: { id: "pat-hearth-items/items:i-4" } }],
	};
	assert.deepEqual(await score(search, grinder, { text: [answer] }), {
		...all,
		records: false,
	});
	assert.deepEqual(
		await score(search, { text: [`${answer} Coffee grinder, burr.`] }),
		{ ...all, facts: false },
	);
});

test("equivalent currency and date notations are recognized", async () => {
	const c = CASES[0]!,
		r = await runConversation(c, goodPlan(c));
	const changed = r.map((x, i) =>
		i === 1
			? { ...x, finalText: x.finalText.replace("42.17 USD", "$42.17") }
			: i === 2
				? {
						...x,
						finalText: x.finalText.replace(
							"2026-12-09T16:30:00Z",
							"December 9, 2026",
						),
					}
				: x,
	);
	assert.equal(scoreConversation(c, changed).dimensions.facts, true);
	assert.equal(scoreConversation(c, changed).dimensions.nothingInvented, true);
	const wrong = changed.map((x, i) =>
		i === 2
			? { ...x, finalText: x.finalText.replace("December 9", "December 8") }
			: x,
	);
	assert.equal(scoreConversation(c, wrong).dimensions.nothingInvented, false);
});
