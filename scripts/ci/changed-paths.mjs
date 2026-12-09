#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Says whether a workflow's jobs run (.github/actions/changed-paths).
//
// A required check must report on every pull request and every merge group. A
// workflow with a trigger-level `paths:` filter starts no run at all when no
// path matches, so its check never reports and the pull request waits forever.
// Such a workflow therefore always starts, and its first job runs this script
// with the workflow's path list:
//
// - pull_request: the files the pull request changes, from the merge base
//   (base.sha...head.sha), as GitHub's own `paths:` filter compares.
// - merge_group: the files the group's head adds to the tip of the branch it
//   merges into (merge_group.base_ref, fetched). Not base_sha: for a later
//   entry in the queue that is the previous entry's temporary commit, so a
//   group would see only its newest pull request's files, and an earlier
//   entry that failed its own group could merge on this group's green result.
//   If the branch cannot be fetched, base_sha is the fallback.
// - Any other event (push, manual run, schedule, workflow_call): run. A push
//   trigger keeps its own `paths:` filter, and a manual run asks for the jobs.
//
// When the changed files cannot be listed, the jobs run: a needless run costs
// minutes, a missed run lets a break merge.
//
// Usage (env): EVENT_NAME, BASE_SHA, HEAD_SHA, BASE_REF (merge groups),
// PATH_PATTERNS (one pattern per line); writes run=true|false to $GITHUB_OUTPUT.

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Lines of a `paths: |` block: blank lines and lines starting with # are
// ignored, so a path list keeps its comments.
export function parsePatterns(text) {
	return text
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "" && !line.startsWith("#"));
}

export const ACTION = "./.github/actions/changed-paths";

// The path list of a parsed workflow's changed-paths step, or null if it has none.
export function workflowPatterns(workflow) {
	for (const job of Object.values(workflow.jobs ?? {})) {
		const step = (job.steps ?? []).find(
			(candidate) => candidate.uses === ACTION,
		);
		if (step) return parsePatterns(step.with?.paths ?? "");
	}
	return null;
}

// GitHub's pattern syntax, the part this repository uses: `*` matches any
// characters except `/`, `**` matches any characters, `**/` also matches no
// directory, and a leading `!` excludes. GitHub's `?`, `+`, `[]` and `{}` mean
// other things than in a shell glob, so a pattern with one is refused rather
// than matched differently from what its author expects. Dotfiles match.
export function patternToRegExp(pattern) {
	if (/[?+[\]{}]/.test(pattern)) {
		throw new Error(
			`Unsupported character in path pattern "${pattern}": use only *, ** and a leading !`,
		);
	}
	let source = "";
	for (let i = 0; i < pattern.length; ) {
		if (pattern.startsWith("**/", i)) {
			source += "(?:.*/)?";
			i += 3;
		} else if (pattern.startsWith("**", i)) {
			source += ".*";
			i += 2;
		} else if (pattern[i] === "*") {
			source += "[^/]*";
			i += 1;
		} else {
			source += pattern[i].replace(/[.^$()|\\/]/g, "\\$&");
			i += 1;
		}
	}
	return new RegExp(`^${source}$`);
}

// As GitHub applies a `paths:` list: patterns apply in order, and a file is
// included when the last pattern that matches it is not a `!` pattern.
export function compilePatterns(patterns) {
	if (patterns.length === 0) throw new Error("No path patterns given");
	const compiled = patterns.map((pattern) => {
		const exclude = pattern.startsWith("!");
		return {
			pattern,
			exclude,
			regExp: patternToRegExp(exclude ? pattern.slice(1) : pattern),
		};
	});
	return (file) => {
		let included = false;
		for (const { exclude, regExp } of compiled)
			if (regExp.test(file)) included = !exclude;
		return included;
	};
}

/**
 * @param {{event: string, files: string[] | null, patterns: string[]}} input
 * @returns {{run: boolean, reason: string}}
 */
export function decide({ event, files, patterns }) {
	const included = compilePatterns(patterns);
	if (event !== "pull_request" && event !== "merge_group") {
		return { run: true, reason: `${event}: not filtered by changed files` };
	}
	if (files === null)
		return { run: true, reason: "the changed files could not be listed" };
	const match = files.find(included);
	if (match !== undefined)
		return { run: true, reason: `${match} matches the path list` };
	return {
		run: false,
		reason: `none of the ${files.length} changed files matches the path list`,
	};
}

const SHA = /^[0-9a-f]{40}$/;

// Changed files from the merge base of base and head to head, or null when git
// cannot say. A commit the checkout lacks is fetched first. Renames are listed
// as a deletion and an addition, so the old path counts too.
export function changedFiles(base, head, { cwd } = {}) {
	if (!SHA.test(base ?? "") || !SHA.test(head ?? "")) return null;
	const git = (args) =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
	const present = (sha) => {
		try {
			git(["cat-file", "-e", `${sha}^{commit}`]);
			return true;
		} catch {
			return false;
		}
	};
	try {
		const missing = [base, head].filter((sha) => !present(sha));
		if (missing.length > 0)
			git(["fetch", "--no-tags", "--filter=blob:none", "origin", ...missing]);
		return git([
			"diff",
			"--name-only",
			"--no-renames",
			"-z",
			`${base}...${head}`,
		])
			.split("\0")
			.filter(Boolean);
	} catch (error) {
		console.log(
			`::warning::Could not list the files changed between ${base} and ${head}: ${error.message}`,
		);
		return null;
	}
}

// The current tip of a branch (refs/heads/...), fetched from origin; the
// local ref when the fetch fails; null when neither exists.
export function branchTip(ref, { cwd } = {}) {
	if (!/^refs\/heads\/[\w./-]+$/.test(ref ?? "")) return null;
	const git = (args) =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	try {
		git(["fetch", "--no-tags", "--filter=blob:none", "origin", ref]);
		return git(["rev-parse", "FETCH_HEAD^{commit}"]);
	} catch {
		try {
			return git(["rev-parse", `${ref}^{commit}`]);
		} catch {
			return null;
		}
	}
}

function main() {
	const {
		EVENT_NAME: event,
		BASE_SHA: baseSha,
		HEAD_SHA: head,
		BASE_REF: baseRef,
		PATH_PATTERNS: text,
		GITHUB_OUTPUT: output,
	} = process.env;
	if (!event || text === undefined || !output) {
		throw new Error("Needs EVENT_NAME, PATH_PATTERNS and GITHUB_OUTPUT.");
	}
	const patterns = parsePatterns(text);
	const filtered = event === "pull_request" || event === "merge_group";
	const base =
		event === "merge_group" ? (branchTip(baseRef) ?? baseSha) : baseSha;
	const files = filtered ? changedFiles(base, head) : null;
	const { run, reason } = decide({ event, files, patterns });
	console.log(`${run ? "Running" : "Skipping"} the jobs: ${reason}.`);
	appendFileSync(output, `run=${run}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
