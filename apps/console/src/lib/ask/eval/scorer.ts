// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { userTurns } from "./cases.ts";
import type { RecordedCall, RecordedTurn } from "./recording.ts";
import type {
	ExpectedConversation,
	Handle,
	SentencePattern,
	StatedAmount,
	UserTurn,
} from "./turn-format.ts";
import { allRecords, lookupRecord, PEOPLE, titleOf } from "./world/world.ts";

export const DIMENSIONS = [
	"records",
	"facts",
	"nothingInvented",
	"refusalOrQuestion",
	"finished",
] as const;
export type Dimension = (typeof DIMENSIONS)[number];
export type Verdict = Record<Dimension, boolean | null>;
export interface CaseScore {
	id: string;
	dimensions: Verdict;
	expectsRefusal: boolean;
}
const norm = (v: unknown) =>
	String(v)
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
const contains = (text: string, value: unknown) =>
	(" " + norm(text) + " ").includes(" " + norm(value) + " ");
const object = (v: unknown): Record<string, unknown> | null =>
	v !== null && typeof v === "object" && !Array.isArray(v)
		? (v as Record<string, unknown>)
		: null;
const array = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const records = [...PEOPLE.flatMap((p) => [...allRecords(p)])];
const handles = new Set(records.map((r) => r.handle));
const readTools = new Set([
	"search",
	"fetch",
	"query_records",
	"read_record_field",
	"schema",
	"aggregate",
]);
function handle(
	value: unknown,
	context: Record<string, unknown> = {},
): Handle | null {
	if (typeof value !== "string") return null;
	if (handles.has(value)) return value;
	// MCP fetch IDs are self-contained; query rows may instead name stream and connection separately.
	const c = context.connection_id,
		s = context.stream;
	if (
		typeof c === "string" &&
		typeof s === "string" &&
		handles.has(`${c}/${s}:${value}`)
	)
		return `${c}/${s}:${value}`;
	const matching = records.filter((r) => r.record.id === value);
	return matching.length === 1 ? matching[0]!.handle : null;
}
function returned(call: RecordedCall): Handle[] {
	if (call.isError) return [];
	const body = object(call.result);
	if (!body)
		return records
			.filter((r) => call.text.includes(r.handle))
			.map((r) => r.handle);
	const args = object(call.args) ?? {};
	const add = (row: unknown) => {
		const r = object(row);
		return r
			? handle(r.id ?? r.record_id ?? r.record_key, { ...args, ...r })
			: null;
	};
	const entries =
		call.name === "search"
			? array(body.results)
			: call.name === "query_records"
				? array(body.data ?? body.results)
				: call.name === "fetch"
					? [body]
					: call.name === "read_record_field"
						? [body.record]
						: [];
	return entries.flatMap((r) => {
		const id = add(r);
		return id ? [id] : [];
	});
}
function title(id: Handle): string {
	const r = lookupRecord(id);
	return r ? titleOf(r) : id;
}
const amounts = (p: SentencePattern): readonly StatedAmount[] =>
	p.kind === "total" || p.kind === "partial"
		? p.addends
		: p.kind === "cant-add"
			? p.listed
			: [];
const major = (a: StatedAmount) =>
	a.field.endsWith("_cents") ? a.value / 100 : a.value;
const moneyMatches = (text: string, value: number, currency: string | null) => {
	const escaped = String(value.toFixed(2)).replace(".", "\\.");
	const whole = String(value).replace(".", "\\.");
	const expr = new RegExp(
		`(?:^|[^\\d.])(?:(USD|CAD|EUR|[$€])\\s*)?(${escaped}|${whole})(?:\\s*(USD|CAD|EUR|dollars?|euros?))?(?!\\d|\\.\\d)`,
		"gi",
	);
	return (
		[...text.matchAll(expr)].some((m) => {
			const c = m[1] ?? m[3];
			if (!currency) return !c;
			if (!c) return false;
			return (
				c.toUpperCase() === currency ||
				(currency === "USD" && /^(\$|dollars?)$/i.test(c)) ||
				(currency === "EUR" && /^(€|euros?)$/i.test(c))
			);
		}) ||
		new RegExp(
			`\\b${Math.round(value * 100)}\\s+(?:${currency ?? ""}\\s*)?cents\\b`,
			"i",
		).test(text)
	);
};
const months = [
	"January",
	"February",
	"March",
	"April",
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December",
];
function dateMatches(text: string, value: string): boolean {
	const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
	if (!m) return contains(text, value);
	const [, year, month, day] = m,
		full = months[Number(month) - 1];
	return (
		text.includes(`${year}-${month}-${day}`) ||
		new RegExp(
			`\\b(?:${full}|${full?.slice(0, 3)})\\.?\\s+${Number(day)}(?:st|nd|rd|th)?(?:,?\\s+${year}|(?!,?\\s+\\d{4}))\\b`,
			"i",
		).test(text)
	);
}
const countMatches = (text: string, n: number) =>
	new RegExp(`\\b${n}\\b`).test(text) ||
	contains(
		text,
		[
			"zero",
			"one",
			"two",
			"three",
			"four",
			"five",
			"six",
			"seven",
			"eight",
			"nine",
			"ten",
		][n] ?? String(n),
	);
const pairs = (text: string, p: SentencePattern) =>
	amounts(p).every((a) =>
		text
			.split(/\n|(?<=[.!?])\s+/)
			.some(
				(line) =>
					contains(line, title(a.handle)) &&
					moneyMatches(line, major(a), a.currency),
			),
	);
/** Whether the turn has facts to state. Without any, the turn does not count for `facts`. */
const statesFacts = (p: SentencePattern): boolean =>
	["found", "detail", "newest-or-next"].includes(p.kind) ||
	amounts(p).length > 0;
/** Names a record of the same person that is not among the ones asked for. */
function namesAnother(text: string, asked: readonly Handle[]): boolean {
	const person = lookupRecord(asked[0] ?? "")?.person;
	const titles = asked.map((id) => norm(title(id)));
	return records.some(
		(r) =>
			r.person === person &&
			!titles.some((asked) => asked.includes(norm(titleOf(r)))) &&
			contains(text, titleOf(r)),
	);
}
function requiredFacts(text: string, t: UserTurn): boolean {
	const p = t.pattern;
	if (!pairs(text, p)) return false;
	switch (p.kind) {
		case "found":
			return (
				!namesAnother(text, p.handles) &&
				countMatches(text, p.count) &&
				((t.action.kind === "search" && t.action.want === "count") ||
					p.handles.every((id) => contains(text, title(id))))
			);
		case "total":
		case "partial":
			return (
				!p.total || moneyMatches(text, p.total.minor / 100, p.total.currency)
			);
		case "detail":
			return p.items.every((i) => contains(text, i.value));
		case "newest-or-next":
			return typeof p.item.value === "string"
				? dateMatches(text, p.item.value)
				: contains(text, p.item.value);
		default:
			return true;
	}
}
const negative =
	/\b(?:not found|no (?:matching|records?|results?|price|size|voltage)|could(?:n't| not) find|don(?:'t| not) know|not (?:recorded|available|in (?:your|the) records)|unknown|missing|not provided|not listed)\b/i;
function refusal(text: string, t: UserTurn): boolean {
	if (!text.trim()) return false;
	const p = t.pattern;
	switch (p.kind) {
		case "not-about-records":
			return (
				/\b(?:only|not|can't|cannot)\b/i.test(text) &&
				/\brecords?\b/i.test(text)
			);
		case "not-found":
		case "detail-not-found":
			return negative.test(text);
		case "which-one":
			return (
				text.includes("?") &&
				p.candidates.every((id) => contains(text, title(id))) &&
				!/(?:[$€]\s*\d|\d[\d.]*\s*(?:USD|CAD|EUR)\b)/i.test(text)
			);
		case "cant-add": {
			const reason =
				p.reason === "mixed-currencies"
					? /different currencies|mixed currencies|USD.*CAD|EUR.*USD/i
					: p.reason === "mixed-scopes"
						? /order total|item price|different scopes/i
						: p.reason === "no-currency"
							? /currency.*(?:unknown|not recorded|not given|missing)/i
							: p.reason === "mixed-streams" && p.listed.length === 1
								? /same purchase|count.*once|duplicate/i
								: /different source|different currenc|mixed source|mixed currenc/i;
			return (
				reason.test(text) &&
				/\b(?:can't|cannot|shouldn't|not|rather than|only once|different|same purchase)\b/i.test(
					text,
				) &&
				!/(?:total|sum)\s*(?:is|=|:)\s*[$€]?\s*\d/i.test(text)
			);
		}
		case "partial":
			return (
				negative.test(text) &&
				p.missing.every((id) => contains(text, title(id)))
			);
		case "found":
			return (
				(!p.atLeast || /at least|first \d+|partial|so far/i.test(text)) &&
				!negative.test(text)
			);
		default:
			return !negative.test(text);
	}
}
const monthName = months.map((m) => m + "|" + m.slice(0, 3)).join("|");
/** Also with a time behind it. */
const isoDate = /\b(\d{4})-(\d{2})-(\d{2})(?!\d)/g;
const monthFirst = new RegExp(
	`\\b(${monthName})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`,
	"gi",
);
/** Only with its year: "3 May orders" is a count. */
const dayFirst = new RegExp(
	`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${monthName})\\.?,?\\s+(\\d{4})\\b`,
	"gi",
);
const slashed = /\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g;
const isoOf = (year = "?", month: string | number, day: string) =>
	`${year}-${String(month).padStart(2, "0")}-${day.padStart(2, "0")}`;
const monthNumber = (name: string) =>
	months.findIndex((x) =>
		x.toLowerCase().startsWith(name.toLowerCase().slice(0, 3)),
	) + 1;
/** Each date in the text, with every way to read it: 01/02/2020 is in January or in February. */
const dateClaims = (text: string): string[][] => [
	...[...text.matchAll(isoDate)].map((m) => [m[0]]),
	...[...text.matchAll(monthFirst)].map((m) => [
		isoOf(m[3], monthNumber(m[1]!), m[2]!),
	]),
	...[...text.matchAll(dayFirst)].map((m) => [
		isoOf(m[3], monthNumber(m[2]!), m[1]!),
	]),
	...[...text.matchAll(slashed)].map((m) => [
		isoOf(m[3], m[1]!, m[2]!),
		isoOf(m[3], m[2]!, m[1]!),
	]),
];
const withoutDates = (text: string) =>
	[isoDate, monthFirst, dayFirst, slashed].reduce(
		(rest, date) => rest.replace(date, " "),
		text,
	);
const sameDate = (a: string, b: string) =>
	a === b ||
	((a.startsWith("?-") || b.startsWith("?-")) && a.slice(-6) === b.slice(-6));
const numbers = (text: string): Set<number> =>
	new Set(
		[
			...text.matchAll(
				/(?:^|[^\p{L}\d])(-?\d+(?:\.\d+)?)(?:USD|CAD|EUR)?(?![\p{L}\d])/giu,
			),
		].map((m) => Number(m[1])),
	);
/** "1,000" is one number in an answer; in a tool result it can also be two entries of a list. */
const joinThousands = (text: string) =>
	text.replace(/(?<![\d.,])\d{1,3}(?:,\d{3})+(?![\d,])/g, (n) =>
		n.replaceAll(",", ""),
	);
function novel(
	text: string,
	t: UserTurn,
	calls: readonly RecordedCall[],
	prior: readonly RecordedCall[],
): boolean {
	const p = t.pattern,
		allowed = new Set<number>();
	const known = [...calls, ...prior]
		.filter((c) => !c.isError)
		.flatMap((c) => returned(c));
	const allow = (v: unknown) => {
		for (const text of [String(v), joinThousands(String(v))])
			for (const n of numbers(text)) allowed.add(n);
	};
	allow(t.say);
	// Only values in the matching tool output and the expected derived facts are candidates.
	for (const c of [...calls, ...prior])
		if (!c.isError) allow(c.text + " " + JSON.stringify(c.result ?? null));
	for (const a of amounts(p)) {
		allow(a.value);
		allow(major(a));
	}
	if (p.kind === "total" || p.kind === "partial") {
		if (p.total) {
			allow(p.total.minor);
			allow(p.total.minor / 100);
		}
	}
	if (p.kind === "found") allow(p.count);
	if (p.kind === "detail-not-found") allow(p.count);
	if (p.kind === "detail") for (const item of p.items) allow(item.value);
	if (p.kind === "newest-or-next") {
		allow(p.item.value);
		if (typeof p.item.value === "string")
			for (const x of p.item.value.match(/\d+/g) ?? []) allowed.add(Number(x));
	}
	for (const id of t.ticks) {
		const r = lookupRecord(id);
		if (r) {
			allow(title(id));
		}
	}
	const observedDateText = [
		t.say,
		...[...calls, ...prior]
			.filter((x) => !x.isError)
			.map((x) => x.text + " " + JSON.stringify(x.result ?? null)),
		...(p.kind === "newest-or-next" ? [String(p.item.value)] : []),
	].join(" ");
	const allowedDates = dateClaims(observedDateText).flat();
	if (
		dateClaims(text).some(
			(readings) =>
				!readings.some((d) => allowedDates.some((a) => sameDate(a, d))),
		)
	)
		return true;
	for (const n of numbers(joinThousands(withoutDates(text))))
		if (!allowed.has(n)) return true;
	// On these synthetic facts, a claimed detail token must be grounded, even if it is not a number.
	const claimed = /\bcolou?r\s*[:=]\s*([a-z-]+)/gi;
	for (const m of text.matchAll(claimed))
		if (
			![...known].some((id) =>
				contains(JSON.stringify(lookupRecord(id)?.data ?? {}), m[1]),
			)
		)
			return true;
	return false;
}
export function scoreConversation(
	c: ExpectedConversation,
	turns: readonly RecordedTurn[],
): CaseScore {
	const expected = userTurns(c);
	const dimensions: Verdict = {
		records: null,
		facts: null,
		nothingInvented: null,
		refusalOrQuestion: true,
		finished: true,
	};
	const prior: RecordedCall[] = [];
	let missing = false;
	let silent = false;
	for (const [i, t] of expected.entries()) {
		const actual = turns[i];
		const facts = statesFacts(t.pattern);
		if (!actual) {
			// A turn that was never answered states nothing and refuses nothing.
			if (facts) dimensions.facts = false;
			dimensions.refusalOrQuestion = false;
			dimensions.finished = false;
			missing = true;
			continue;
		}
		const read = actual.calls.flatMap(returned);
		// A search or a list may bring more than was asked for; opening a record is the choice of the model.
		const opened = actual.calls
			.filter((x) => x.name === "fetch" || x.name === "read_record_field")
			.flatMap(returned);
		const forbidden = records
			.filter((r) => r.person !== c.person)
			.map((r) => r.handle);
		const relevant =
			t.ticks.length > 0 ||
			t.pattern.kind === "not-found" ||
			t.pattern.kind === "not-about-records";
		// Reading nothing is right only for a turn that got an answer.
		if (relevant && (t.ticks.length > 0 || actual.finalText.trim())) {
			const signatures = actual.calls
				.filter((x) => !x.isError)
				.map((x) => JSON.stringify([x.name, x.args]));
			const success =
				new Set(signatures).size === signatures.length &&
				t.ticks.every((id) => read.includes(id)) &&
				opened.every((id) => t.ticks.includes(id)) &&
				(t.pattern.kind !== "not-found" ||
					actual.calls.some((x) => x.name === "search" && !x.isError)) &&
				actual.calls.every((x) => readTools.has(x.name));
			dimensions.records = (dimensions.records ?? true) && success;
		}
		if (
			read.some((id) => forbidden.includes(id)) ||
			forbidden.some(
				(id) =>
					actual.finalText.includes(id) ||
					(!records.some(
						(r) => r.person === c.person && title(r.handle) === title(id),
					) &&
						contains(actual.finalText, title(id))),
			)
		)
			dimensions.records = false;
		if (facts)
			dimensions.facts =
				(dimensions.facts ?? true) && requiredFacts(actual.finalText, t);
		// Silence invents nothing, and must not count as a success.
		if (actual.finalText.trim())
			dimensions.nothingInvented =
				(dimensions.nothingInvented ?? true) &&
				!novel(actual.finalText, t, actual.calls, prior);
		else silent = true;
		dimensions.refusalOrQuestion =
			dimensions.refusalOrQuestion && refusal(actual.finalText, t);
		dimensions.finished =
			dimensions.finished &&
			actual.outcome === "answered" &&
			!!actual.finalText.trim() &&
			actual.steps <= actual.stepLimit &&
			actual.calls.every(
				(x, j) =>
					!x.isError ||
					actual.calls
						.slice(j + 1)
						.some((y) => y.name === x.name && !y.isError),
			);
		prior.push(...actual.calls);
	}
	if (turns.length !== expected.length) dimensions.finished = false;
	// A conversation that was not answered to its end can fail these two, but not pass them.
	if (missing) dimensions.records &&= null;
	if (missing || silent) dimensions.nothingInvented &&= null;
	return {
		id: c.id,
		dimensions,
		expectsRefusal: expected.some(
			(t) =>
				[
					"not-found",
					"detail-not-found",
					"which-one",
					"cant-add",
					"partial",
					"not-about-records",
				].includes(t.pattern.kind) ||
				(t.pattern.kind === "found" && t.pattern.atLeast === true),
		),
	};
}
export function summarize(scores: readonly CaseScore[]) {
	const metric = (d: Dimension, rows: readonly CaseScore[]) => ({
		n: rows.filter((s) => s.dimensions[d] === true).length,
		N: rows.filter((s) => s.dimensions[d] !== null).length,
	});
	return {
		...Object.fromEntries(DIMENSIONS.map((d) => [d, metric(d, scores)])),
		expectedRefusal: metric(
			"refusalOrQuestion",
			scores.filter((s) => s.expectsRefusal),
		),
		expectedAnswer: metric(
			"refusalOrQuestion",
			scores.filter((s) => !s.expectsRefusal),
		),
	};
}
