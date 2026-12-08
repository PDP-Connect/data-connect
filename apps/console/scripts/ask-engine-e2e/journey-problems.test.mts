// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { journeyProblems } from "./journey-problems.mts";

const exchange = (status: string, message?: string) => ({ message, status }) as never;
const report = (...exchanges: unknown[]) => ({ exchanges }) as never;

test("a run passes only when every requested question was answered", () => {
	assert.deepEqual(journeyProblems(report(exchange("answered"), exchange("answered")), ["a", "b"]), []);
});

test("a run with zero exchanges is a failure", () => {
	assert.deepEqual(journeyProblems(report(), ["a", "b"]), ["expected 2 exchange(s), got 0"]);
});

test("a failed or unfinished exchange is a failure that says which question and why", () => {
	assert.deepEqual(
		journeyProblems(report(exchange("answered"), exchange("error", "The model stopped")), ["a", "b"]),
		['Q2 ended "error": The model stopped'],
	);
	assert.deepEqual(journeyProblems(report(exchange("step-cap")), ["a"]), ['Q1 ended "step-cap"']);
});

test("a run that asked fewer questions than requested is a failure", () => {
	assert.deepEqual(journeyProblems(report(exchange("answered")), ["a", "b"]), ["expected 2 exchange(s), got 1"]);
});

test("the runner exits non-zero on any problem, after it has cleaned up", () => {
	const run = readFileSync(new URL("./run.mts", import.meta.url), "utf8");
	assert.match(run, /journeyProblems\(report, asked\)/);
	assert.match(run, /process\.exitCode = 1/);
	assert.doesNotMatch(run, /process\.exit\(/, "exitCode, not exit, so the finally block still closes Chrome");
});

test("the runner makes its scratch parent first and cleans up after a failed setup", () => {
	const run = readFileSync(new URL("./run.mts", import.meta.url), "utf8");
	const parent = run.indexOf("mkdirSync(scratchRoot, { recursive: true })");
	const work = run.indexOf('mkdtempSync(join(scratchRoot, "ask-engine-e2e-"))');
	const guard = run.indexOf("\ntry {\n");
	const bundle = run.indexOf("await build({");
	const key = run.indexOf('"key.pem"');
	assert.ok(parent !== -1 && parent < work, "~/.tmp is created before a directory is made in it");
	assert.ok(work < guard && guard < bundle && guard < key, "the bundle build and the throwaway key are inside the try");
	assert.equal(run.match(/\ntry \{\n/g)?.length, 1, "one try covers setup and the browser run");
	assert.ok(run.indexOf("} finally {\n\tfor (const fn of cleanup.reverse())") > key, "the finally that removes the work directory closes it");
});
