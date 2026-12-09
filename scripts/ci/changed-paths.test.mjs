// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load } from "js-yaml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	branchTip,
	changedFiles,
	compilePatterns,
	decide,
	parsePatterns,
	patternToRegExp,
} from "./changed-paths.mjs";

const script = join(process.cwd(), "scripts", "ci", "changed-paths.mjs");

describe("path patterns", () => {
	it("reads one pattern per line and skips blank and comment lines", () => {
		expect(
			parsePatterns("  # the consumer\n  src/**\n\n  package.json\n"),
		).toEqual(["src/**", "package.json"]);
	});

	it("matches as GitHub's paths filter does", () => {
		const cases = [
			["src/**", "src/a/b.ts", true],
			["src/**", "src", false],
			["src/**", "other/src/a.ts", false],
			["packages/**", "packages/a/.eslintrc", true],
			["tsconfig*.json", "tsconfig.app.json", true],
			["tsconfig*.json", "apps/tsconfig.json", false],
			["docker-compose*.yml", "docker-compose.neko.yml", true],
			["scripts/core-oracle.*", "scripts/core-oracle.test.mjs", true],
			[
				"deploy/docker/check-image-secrets*",
				"deploy/docker/check-image-secrets.test.sh",
				true,
			],
			["**/README.md", "README.md", true],
			["**/README.md", "docs/README.md", true],
			[".github/workflows/release.yml", ".github/workflows/release.yml", true],
			[".github/workflows/release.yml", ".github/workflows/releaseXyml", false],
		];
		for (const [pattern, file, expected] of cases) {
			expect(patternToRegExp(pattern).test(file), `${pattern} ${file}`).toBe(
				expected,
			);
		}
	});

	it("lets a later ! pattern exclude and a later pattern include again", () => {
		const included = compilePatterns([
			"docs/**",
			"!docs/drafts/**",
			"docs/drafts/keep.md",
		]);
		expect(included("docs/a.md")).toBe(true);
		expect(included("docs/drafts/b.md")).toBe(false);
		expect(included("docs/drafts/keep.md")).toBe(true);
	});

	// GitHub reads ? and + as repeats of the previous character, not as shell globs.
	it("refuses syntax it would match differently from GitHub, and an empty list", () => {
		for (const pattern of [
			"src/?.ts",
			"src/a+.ts",
			"src/[ab].ts",
			"src/{a,b}.ts",
		]) {
			expect(() => patternToRegExp(pattern), pattern).toThrow(
				"Unsupported character",
			);
		}
		expect(() => compilePatterns([])).toThrow("No path patterns");
	});
});

describe("decide", () => {
	const patterns = ["src/**"];

	it("runs on a pull request or merge group that changes a listed path, and only then", () => {
		for (const event of ["pull_request", "merge_group"]) {
			expect(
				decide({ event, files: ["docs/a.md", "src/a.ts"], patterns }).run,
				event,
			).toBe(true);
			expect(decide({ event, files: ["docs/a.md"], patterns }).run, event).toBe(
				false,
			);
			expect(decide({ event, files: [], patterns }).run, event).toBe(false);
		}
	});

	it("runs when the changed files are unknown", () => {
		expect(decide({ event: "merge_group", files: null, patterns })).toEqual({
			run: true,
			reason: "the changed files could not be listed",
		});
	});

	it("runs on every other event, whatever changed", () => {
		for (const event of ["push", "workflow_dispatch", "schedule", "release"]) {
			expect(decide({ event, files: ["docs/a.md"], patterns }).run, event).toBe(
				true,
			);
		}
	});
});

// A real repository: the base moves on after the pull request branched, as it
// does while a pull request waits, and the merge queue builds the group on the
// moved base.
describe("changed files in git", () => {
	let dir;
	const commits = {};
	const git = (...args) =>
		execFileSync(
			"git",
			[
				"-c",
				"user.name=t",
				"-c",
				"user.email=t@example.invalid",
				"-c",
				"commit.gpgsign=false",
				...args,
			],
			{
				cwd: dir,
				encoding: "utf8",
			},
		).trim();
	const commit = (name, files) => {
		for (const [file, text] of Object.entries(files)) {
			if (text === null) git("rm", "-q", file);
			else {
				writeFileSync(join(dir, file), text);
				git("add", file);
			}
		}
		git("commit", "-q", "-m", name);
		commits[name] = git("rev-parse", "HEAD");
	};

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "changed-paths-"));
		git("init", "-q", "-b", "integration");
		commit("start", { "a.txt": "a", "old.txt": "rename me" });
		git("checkout", "-q", "-b", "feature");
		commit("pr", {
			"src.txt": "the pull request",
			"new.txt": "rename me",
			"old.txt": null,
		});
		git("checkout", "-q", "integration");
		commit("base-moved", { "b.txt": "someone else's merge" });
		// What the merge queue builds: the pull request merged onto the moved base.
		git("merge", "-q", "--no-ff", "-m", "queue", "feature");
		commits.queue = git("rev-parse", "HEAD");
	});

	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	it("lists a pull request's files from the merge base, not what the base gained since", () => {
		expect(
			changedFiles(commits["base-moved"], commits.pr, { cwd: dir }).sort(),
		).toEqual(["new.txt", "old.txt", "src.txt"]);
	});

	it("lists the files a merge group adds to its base", () => {
		expect(
			changedFiles(commits["base-moved"], commits.queue, { cwd: dir }).sort(),
		).toEqual(["new.txt", "old.txt", "src.txt"]);
	});

	it("returns null when a commit is malformed or cannot be fetched", () => {
		expect(changedFiles("", commits.queue, { cwd: dir })).toBeNull();
		expect(changedFiles("not-a-sha", commits.queue, { cwd: dir })).toBeNull();
		expect(
			changedFiles("f".repeat(40), commits.queue, { cwd: dir }),
		).toBeNull();
	});

	// The action's own entry point, as a merge group runs it.
	const runScript = (env) => {
		const output = join(dir, "output");
		writeFileSync(output, "");
		execFileSync(process.execPath, [script], {
			cwd: dir,
			env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, ...env },
			stdio: ["ignore", "pipe", "pipe"],
		});
		return readFileSync(output, "utf8");
	};

	it("writes run=true or run=false for a merge group", () => {
		const group = {
			EVENT_NAME: "merge_group",
			BASE_SHA: commits["base-moved"],
			HEAD_SHA: commits.queue,
		};
		expect(runScript({ ...group, PATH_PATTERNS: "# comment\nsrc.txt\n" })).toBe(
			"run=true\n",
		);
		expect(runScript({ ...group, PATH_PATTERNS: "b.txt\n" })).toBe(
			"run=false\n",
		);
		expect(
			runScript({
				EVENT_NAME: "merge_group",
				BASE_SHA: "",
				HEAD_SHA: "",
				PATH_PATTERNS: "b.txt",
			}),
		).toBe("run=true\n");
		expect(runScript({ EVENT_NAME: "push", PATH_PATTERNS: "b.txt" })).toBe(
			"run=true\n",
		);
	});
});

describe("a merge group behind another entry in the queue", () => {
	let dir;
	const git = (...args) =>
		execFileSync(
			"git",
			[
				"-c",
				"user.name=t",
				"-c",
				"user.email=t@example.invalid",
				"-c",
				"commit.gpgsign=false",
				...args,
			],
			{ cwd: dir, encoding: "utf8" },
		).trim();
	const commit = (file) => {
		writeFileSync(join(dir, file), file);
		git("add", file);
		git("commit", "-q", "-m", file);
		return git("rev-parse", "HEAD");
	};

	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	it("diffs against the branch tip, so the earlier entry's files count too", () => {
		dir = mkdtempSync(join(tmpdir(), "changed-paths-queue-"));
		git("init", "-q", "-b", "integration");
		const tip = commit("start.txt");
		// The queue's temporary commits: entry 1 on the tip, entry 2 on entry 1.
		git("checkout", "-q", "-b", "gh-readonly-queue");
		const first = commit("first-entry.txt");
		const second = commit("second-entry.txt");
		expect(branchTip("refs/heads/integration", { cwd: dir })).toBe(tip);
		expect(branchTip("not-a-branch", { cwd: dir })).toBeNull();

		const output = join(dir, "output");
		const run = (env) => {
			writeFileSync(output, "");
			execFileSync(process.execPath, [script], {
				cwd: dir,
				env: {
					PATH: process.env.PATH,
					GITHUB_OUTPUT: output,
					EVENT_NAME: "merge_group",
					BASE_SHA: first,
					HEAD_SHA: second,
					PATH_PATTERNS: "first-entry.txt",
					...env,
				},
				stdio: ["ignore", "pipe", "pipe"],
			});
			return readFileSync(output, "utf8");
		};
		// base_sha alone (entry 1's commit) would hide entry 1's change.
		expect(changedFiles(first, second, { cwd: dir })).toEqual([
			"second-entry.txt",
		]);
		expect(run({ BASE_REF: "refs/heads/integration" })).toBe("run=true\n");
		// Without a usable branch, base_sha is the fallback.
		expect(run({ BASE_REF: "" })).toBe("run=false\n");
	});
});

describe(".github/actions/changed-paths", () => {
	it("passes the pull request's or the merge group's base, head and branch to the script", () => {
		const action = load(
			readFileSync(
				join(
					process.cwd(),
					".github",
					"actions",
					"changed-paths",
					"action.yml",
				),
				"utf8",
			),
		);
		const step = action.runs.steps.find(
			(candidate) => candidate.id === "decide",
		);
		expect(step.run).toBe("node scripts/ci/changed-paths.mjs");
		expect(step.env).toEqual({
			EVENT_NAME: "${{ github.event_name }}",
			BASE_SHA:
				"${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}",
			HEAD_SHA:
				"${{ github.event.pull_request.head.sha || github.event.merge_group.head_sha }}",
			BASE_REF: "${{ github.event.merge_group.base_ref }}",
			PATH_PATTERNS: "${{ inputs.paths }}",
		});
		expect(action.outputs.run.value).toBe("${{ steps.decide.outputs.run }}");
	});
});
