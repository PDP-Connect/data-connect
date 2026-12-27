// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Explicit hand-run entry point, never used by the normal tests.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applicable, CASES, EXCLUDED } from "./cases.ts";
import { loadHeldOut, NOT_PROVIDED } from "./held-out.ts";
import { manualModel } from "./manual-model.ts";
import { runConversation } from "./run.ts";
import { scoreConversation, summarize } from "./scorer.ts";

/** Our own words only: a caught error could hold the address or the reply. */
function refuse(problem: string) {
	console.error(problem);
	process.exitCode = 1;
}

async function main() {
	const root = fileURLToPath(new URL("../../../../../../", import.meta.url));
	const baseUrl = process.env.ASK_EVAL_BASE_URL,
		model = process.env.ASK_EVAL_MODEL;
	if (!baseUrl || !model)
		return refuse("Set ASK_EVAL_BASE_URL and ASK_EVAL_MODEL to run manually.");
	const temperature = Number(process.env.ASK_EVAL_TEMPERATURE ?? "0");
	const repeats = Number(process.env.ASK_EVAL_REPEATS ?? "1");
	if (
		!Number.isFinite(temperature) ||
		temperature < 0 ||
		!Number.isInteger(repeats) ||
		repeats < 1 ||
		repeats > 100
	)
		return refuse("ASK_EVAL_TEMPERATURE must be 0 or more, ASK_EVAL_REPEATS 1 to 100.");
	const held = loadHeldOut(process.env, root);
	if (held.status === "invalid") {
		for (const problem of held.errors)
			console.error(problem.path, problem.code);
		process.exitCode = 1;
	} else if (
		held.status === "absent" &&
		process.env.ASK_HELD_OUT_REQUIRED === "1"
	) {
		console.error(NOT_PROVIDED);
		process.exitCode = 1;
	}
	if (!process.exitCode) {
		const directory = join(
			root,
			"reports",
			"ask-eval",
			new Date().toISOString().replace(/[:.]/g, "-"),
		);
		mkdirSync(directory, { recursive: true });
		const bySet = new Map<string, ReturnType<typeof scoreConversation>[][]>();
		for (let attempt = 1; attempt <= repeats; attempt++) {
			for (const [name, cases] of [
				["development", CASES],
				[
					"held-out",
					held.status === "loaded" ? held.conversations.filter(applicable) : [],
				],
			] as const) {
				if (name === "held-out" && held.status === "absent") {
					console.log(NOT_PROVIDED);
					continue;
				}
				const results = [];
				const recordings: Record<string, unknown> = {};
				for (const c of cases) {
					const engine = manualModel({
						baseUrl,
						model,
						apiKey: process.env.ASK_EVAL_API_KEY,
						temperature,
					});
					const recording = await runConversation(c, engine);
					recordings[c.id] = recording;
					results.push(scoreConversation(c, recording));
				}
				// Zeros all the way down would read like a bad model, not like a wrong address or key.
				if (
					cases.length > 0 &&
					results.every((r) => r.dimensions.nothingInvented === null)
				)
					return refuse(
						"The model gave no answer at all. Check the address, the model name and the key. No score was written.",
					);
				const list = bySet.get(name) ?? [];
				list.push(results);
				bySet.set(name, list);
				const report = {
					set: name,
					model,
					attempt,
					excluded:
						name === "development"
							? Object.keys(EXCLUDED).length
							: held.status === "loaded"
								? held.conversations.length - cases.length
								: 0,
					metrics: summarize(results),
					cases: results,
					// The answers behind the numbers. Held-out cases stay out of every report.
					...(name === "development" ? { recordings } : {}),
				};
				console.log(JSON.stringify(report.metrics));
				console.table(results.map((r) => ({ id: r.id, ...r.dimensions })));
				writeFileSync(
					resolve(directory, `${name}-${attempt}.json`),
					JSON.stringify(report, null, 2) + "\n",
					{ mode: 0o600 },
				);
			}
		}
		for (const [name, runs] of bySet) {
			const first = runs[0] ?? [];
			const combine = (all: boolean) =>
				first.map((row, i) => ({
					...row,
					dimensions: Object.fromEntries(
						Object.keys(row.dimensions).map((key) => {
							const d = key as keyof typeof row.dimensions;
							const values = runs
								.map((run) => run[i]?.dimensions[d])
								.filter((v) => v !== null && v !== undefined);
							return [
								key,
								values.length === 0
									? null
									: all
										? values.every(Boolean)
										: values.some(Boolean),
							];
						}),
					) as typeof row.dimensions,
				}));
			const summary = {
				set: name,
				repeats,
				passAll: summarize(combine(true)),
				passAny: summarize(combine(false)),
			};
			console.log(JSON.stringify(summary));
			writeFileSync(
				resolve(directory, `${name}-repeats.json`),
				JSON.stringify(summary, null, 2) + "\n",
				{ mode: 0o600 },
			);
		}
	}
}
void main().catch(() => {
	console.error("Evaluation did not complete.");
	process.exitCode = 1;
});
