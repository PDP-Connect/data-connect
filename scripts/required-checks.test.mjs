// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// .github/required-checks.json is the list of checks the branch rules require
// before a pull request merges into main. Each
// workflow that starts on such a pull request is either blocking, with one
// summary job whose name is on the list, or named as advisory with a reason.
//
// A required check that never reports blocks the queue forever, and a job that
// can fail outside the summary's needs lets a break merge. These tests hold
// every blocking workflow to the shape that rules out both.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";
import {
	ACTION,
	compilePatterns,
	workflowPatterns,
} from "./ci/changed-paths.mjs";

const root = process.cwd();
const workflowsDir = join(root, ".github", "workflows");
const config = JSON.parse(
	readFileSync(join(root, ".github", "required-checks.json"), "utf8"),
);
const workflows = readdirSync(workflowsDir)
	.filter((file) => file.endsWith(".yml") || file.endsWith(".yaml"))
	.sort()
	.map((file) => ({
		file,
		workflow: load(readFileSync(join(workflowsDir, file), "utf8")),
	}));

const SUMMARY = "passed";
const FILTER = "changes";
const GATED = `needs.${FILTER}.outputs.run == 'true'`;
const STATUS_FUNCTION = /\b(always|cancelled|failure|success)\s*\(/;

const globToRegExp = (glob) =>
	new RegExp(
		`^${glob
			.replace(/[.+^${}()|[\]\\]/g, "\\$&")
			.replace(/\*\*/g, "\0")
			.replace(/\*/g, "[^/]*")
			.replace(/\0/g, ".*")}$`,
	);

// Whether a pull request into `branch` starts the workflow.
function startsOnPullRequestInto(workflow, branch) {
	const on = workflow.on;
	if (typeof on === "string") return on === "pull_request";
	if (Array.isArray(on)) return on.includes("pull_request");
	if (!on || !("pull_request" in on)) return false;
	const filter = on.pull_request ?? {};
	if (
		filter.branches &&
		!filter.branches.some((glob) => globToRegExp(glob).test(branch))
	)
		return false;
	if (
		filter["branches-ignore"]?.some((glob) => globToRegExp(glob).test(branch))
	)
		return false;
	return true;
}

const asList = (value) =>
	value === undefined ? [] : Array.isArray(value) ? value : [value];
const jobName = (id, job) => job.name ?? id;

const blocking = workflows.filter(
	({ file, workflow }) =>
		startsOnPullRequestInto(workflow, config.branch) &&
		!(file in config.advisory),
);

// The problems that make a workflow unfit to be required, as readable strings.
function blockingWorkflowProblems(workflow) {
	const problems = [];
	const on = workflow.on ?? {};
	const pullRequest = on.pull_request ?? {};
	if (!("merge_group" in on)) problems.push("does not start on merge_group");
	for (const key of ["paths", "paths-ignore"]) {
		if (key in pullRequest)
			problems.push(
				`filters pull_request by ${key}; a run that never starts never reports`,
			);
	}
	if (pullRequest.types) {
		for (const type of ["opened", "synchronize", "reopened"]) {
			if (!pullRequest.types.includes(type))
				problems.push(`pull_request types leave out ${type}`);
		}
	}

	const jobs = workflow.jobs ?? {};
	const summary = jobs[SUMMARY];
	if (!summary) return [...problems, `has no "${SUMMARY}" job`];
	if (summary.name !== `${workflow.name} passed`)
		problems.push(`"${SUMMARY}" is not named "${workflow.name} passed"`);
	if (summary.if !== "always()")
		problems.push(`"${SUMMARY}" does not run if: always()`);
	if (summary.strategy)
		problems.push(`"${SUMMARY}" has a matrix, so its check name varies`);
	const others = Object.keys(jobs).filter((id) => id !== SUMMARY);
	const needs = asList(summary.needs);
	const missing = others.filter((id) => !needs.includes(id));
	if (missing.length > 0)
		problems.push(`"${SUMMARY}" does not need ${missing.join(", ")}`);
	const run = summary.steps?.map((step) => step.run ?? "").join("\n") ?? "";
	if (
		summary.steps?.[0]?.env?.NEEDS !== "${{ toJSON(needs) }}" ||
		!run.includes(`.result == "success" or .result == "skipped"`)
	) {
		problems.push(
			`"${SUMMARY}" does not fail on every result other than success and skipped`,
		);
	}

	// A path-filtered workflow: the filter job runs first, always, and every
	// other job runs only when it says so.
	const patterns = workflowPatterns(workflow);
	if (patterns !== null) {
		const filter = jobs[FILTER];
		if (!filter?.steps?.some((step) => step.uses === ACTION))
			problems.push(`the changed-paths step is not in a "${FILTER}" job`);
		else if (filter.needs !== undefined || filter.if !== undefined)
			problems.push(`"${FILTER}" has needs or an if, so it may not run`);
		try {
			compilePatterns(patterns);
		} catch (error) {
			problems.push(error.message);
		}
		const gated = new Map();
		const isGated = (id, seen = new Set()) => {
			if (gated.has(id)) return gated.get(id);
			if (seen.has(id)) return false;
			seen.add(id);
			const job = jobs[id];
			const jobNeeds = asList(job.needs);
			const condition = String(job.if ?? "");
			const direct =
				jobNeeds.includes(FILTER) &&
				(condition === GATED || condition.startsWith(`${GATED} && (`));
			// A job that needs a gated job is skipped with it, unless a status
			// function in its own if: lets it run anyway.
			const inherited =
				!STATUS_FUNCTION.test(condition) &&
				jobNeeds.some(
					(need) => need !== FILTER && jobs[need] && isGated(need, seen),
				);
			const result = direct || inherited;
			gated.set(id, result);
			return result;
		};
		for (const id of others) {
			if (id !== FILTER && !isGated(id))
				problems.push(`job "${id}" runs whatever the changed files are`);
		}
	}
	return problems;
}

describe("required checks", () => {
	it("lists exactly the summary check of each blocking workflow", () => {
		const derived = blocking
			.map(({ workflow }) => `${workflow.name} passed`)
			.sort();
		expect(config.required).toEqual(derived);
		expect([...config.required].sort()).toEqual(config.required);
	});

	it("holds every blocking workflow to a shape that always reports and never passes a failure", () => {
		expect(blocking.length).toBeGreaterThan(0);
		const problems = Object.fromEntries(
			blocking
				.map(({ file, workflow }) => [file, blockingWorkflowProblems(workflow)])
				.filter(([, list]) => list.length > 0),
		);
		expect(problems).toEqual({});
	});

	it("gives no other job the name of a required check", () => {
		const names = workflows.flatMap(({ workflow }) =>
			Object.entries(workflow.jobs ?? {}).map(([id, job]) => jobName(id, job)),
		);
		for (const required of config.required) {
			expect(
				names.filter((name) => name === required),
				required,
			).toHaveLength(1);
		}
	});

	it("names only advisory workflows that exist and start on pull requests into the branch", () => {
		for (const [file, reason] of Object.entries(config.advisory)) {
			const entry = workflows.find((candidate) => candidate.file === file);
			expect(entry, file).toBeDefined();
			expect(startsOnPullRequestInto(entry.workflow, config.branch), file).toBe(
				true,
			);
			expect(reason.length, file).toBeGreaterThan(0);
		}
	});
});

// The checks above must catch each way a workflow can go wrong.
describe("blocking workflow shape", () => {
	const passed = (needs) => ({
		name: "w passed",
		needs,
		if: "always()",
		"runs-on": "ubuntu-latest",
		steps: [
			{
				env: { NEEDS: "${{ toJSON(needs) }}" },
				run: `jq -e 'all(.[]; .result == "success" or .result == "skipped")' <<< "$NEEDS"`,
			},
		],
	});
	const changes = { steps: [{ uses: ACTION, with: { paths: "src/**\n" } }] };
	const good = () => ({
		name: "w",
		on: { pull_request: {}, merge_group: {} },
		jobs: {
			changes: structuredClone(changes),
			build: { needs: "changes", if: GATED },
			test: { needs: ["build"], if: "github.event_name != 'push'" },
			deploy: {
				needs: ["changes", "build"],
				if: `${GATED} && (github.ref == 'refs/heads/integration')`,
			},
			passed: passed(["changes", "build", "test", "deploy"]),
		},
	});

	it("accepts the shape the workflows use", () => {
		expect(blockingWorkflowProblems(good())).toEqual([]);
	});

	it("rejects each break", () => {
		const cases = [
			[(w) => delete w.on.merge_group, "does not start on merge_group"],
			[
				(w) => (w.on.pull_request.paths = ["src/**"]),
				"filters pull_request by paths",
			],
			[
				(w) => (w.on.pull_request.types = ["opened"]),
				"pull_request types leave out synchronize",
			],
			[
				(w) => (w.jobs.passed.needs = ["changes", "build", "test"]),
				`"passed" does not need deploy`,
			],
			[(w) => (w.jobs.passed.if = "success()"), "does not run if: always()"],
			[(w) => (w.jobs.passed.name = "w summary"), `is not named "w passed"`],
			[
				(w) => (w.jobs.passed.steps[0].run = "true"),
				"does not fail on every result",
			],
			[(w) => delete w.jobs.passed, `has no "passed" job`],
			[(w) => delete w.jobs.build.if, `job "build" runs whatever`],
			[(w) => (w.jobs.test.if = "always()"), `job "test" runs whatever`],
			[
				(w) => (w.jobs.changes.if = "github.event_name == 'pull_request'"),
				`"changes" has needs or an if`,
			],
			[
				(w) => (w.jobs.changes.steps[0].with.paths = "src/?.ts"),
				"Unsupported character",
			],
		];
		for (const [breakIt, problem] of cases) {
			const workflow = good();
			breakIt(workflow);
			expect(blockingWorkflowProblems(workflow).join("\n"), problem).toContain(
				problem,
			);
		}
	});

	it("reads which pull requests start a workflow", () => {
		expect(
			startsOnPullRequestInto(
				{
					on: { pull_request: { "branches-ignore": ["testeng/integration"] } },
				},
				"integration",
			),
		).toBe(true);
		expect(
			startsOnPullRequestInto(
				{ on: { pull_request: { branches: ["main"] } } },
				"integration",
			),
		).toBe(false);
		expect(
			startsOnPullRequestInto(
				{ on: { pull_request: { "branches-ignore": ["integ*"] } } },
				"integration",
			),
		).toBe(false);
		expect(
			startsOnPullRequestInto({ on: { pull_request: null } }, "integration"),
		).toBe(true);
		expect(
			startsOnPullRequestInto({ on: ["push", "pull_request"] }, "integration"),
		).toBe(true);
		expect(startsOnPullRequestInto({ on: { push: {} } }, "integration")).toBe(
			false,
		);
	});
});

describe("scheduled runs", () => {
	// Nobody sees a scheduled run, so a red one must open an issue.
	const REPORT = "reference-nightly-report.yml";
	// Red here is a result, not a fault: it stays red while any rule is unmet.
	const RESULT_ONLY = ["data-connect-conformance.yml"];

	it("are all watched by the report", () => {
		const watched = workflows.find(({ file }) => file === REPORT).workflow.on
			.workflow_run.workflows;
		const scheduled = workflows
			.filter(
				({ file, workflow }) =>
					workflow.on?.schedule && !RESULT_ONLY.includes(file),
			)
			.map(({ workflow }) => workflow.name);
		expect([...watched].sort()).toEqual(scheduled.sort());
	});
});

it("pins conformance artifact exchange to the immutable release workflow actions", () => {
	const conformance = workflows.find(({ file }) => file === "data-connect-conformance.yml").workflow;
	const release = workflows.find(({ file }) => file === "release.yml").workflow;
	const uses = (workflow) =>
		Object.values(workflow.jobs).flatMap((job) =>
			(job.steps ?? []).flatMap((step) => step.uses ? [step.uses] : []),
		);
	for (const name of ["actions/upload-artifact", "actions/download-artifact"]) {
		const prefix = name + "@";
		const releasePins = [...new Set(uses(release).filter((use) => use.startsWith(prefix)))];
		expect(releasePins).toHaveLength(1);
		const refs = uses(conformance).filter((use) => use.startsWith(prefix));
		expect(refs.length).toBeGreaterThan(0);
		for (const ref of refs) {
			expect(ref.slice(prefix.length)).toMatch(/^[0-9a-f]{40}$/);
			expect(ref).toBe(releasePins[0]);
		}
	}
});

it("uses one immutable stable Rust setup action for tests and release", () => {
	const setup = (file) => {
		const workflow = workflows.find((entry) => entry.file === file).workflow;
		return Object.values(workflow.jobs).flatMap((job) =>
			(job.steps ?? []).filter((step) => step.uses?.startsWith("dtolnay/rust-toolchain@")),
		);
	};
	const steps = [...setup("release.yml"), ...setup("rust-unit-tests.yml")];
	expect(steps).toHaveLength(2);
	expect(new Set(steps.map((step) => step.uses)).size).toBe(1);
	for (const step of steps) {
		expect(step.uses).toMatch(/^dtolnay\/rust-toolchain@[0-9a-f]{40}$/);
		expect(step.with.toolchain).toBe("stable");
	}
});
