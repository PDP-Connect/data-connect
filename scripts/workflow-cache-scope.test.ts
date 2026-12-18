// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";

// The repo's Actions cache is capped at 10 GB and each pull-request ref is its own
// cache scope. A combined actions/cache step saves on every PR that misses, which
// evicts the integration caches every PR restores from. PR workflows restore only;
// they save from push runs with actions/cache/save.
const workflowsDir = resolve(import.meta.dirname, "../.github/workflows");

type Step = { name?: string; uses?: string; with?: Record<string, unknown> };
type Workflow = { on?: unknown; jobs?: Record<string, { steps?: Step[] }> };

function runsOnPullRequest(on: unknown): boolean {
	if (typeof on === "string") return on === "pull_request";
	if (Array.isArray(on)) return on.includes("pull_request");
	return typeof on === "object" && on !== null && "pull_request" in on;
}

function combinedCacheSteps(file: string): string[] {
	const workflow = load(
		readFileSync(join(workflowsDir, file), "utf8"),
	) as Workflow;
	if (!runsOnPullRequest(workflow.on)) return [];
	return Object.entries(workflow.jobs ?? {}).flatMap(([job, { steps = [] }]) =>
		steps
			// setup-node's `cache` input saves in its post step on any event, and
			// the pinned setup-node also caches the package manager automatically
			// unless package-manager-cache is false.
			.filter(
				(step) =>
					step.uses?.startsWith("actions/cache@") ||
					(step.uses?.startsWith("actions/setup-node@") &&
						(step.with?.cache !== undefined ||
							(step.with?.["package-manager-cache"] !== false &&
								step.with?.["package-manager-cache"] !== "false"))),
			)
			.map((step) => `${file} ${job}: ${step.name ?? step.uses}`),
	);
}

describe("workflow cache scope", () => {
	it("pull-request workflows never save caches from a PR ref", () => {
		const files = readdirSync(workflowsDir).filter((file) =>
			/\.ya?ml$/u.test(file),
		);
		expect(files.flatMap(combinedCacheSteps)).toEqual([]);
	});

	it("keeps Console build cache restores within the same dependency settings", () => {
		const action = load(readFileSync(resolve(import.meta.dirname, "../.github/actions/console-build-cache/action.yml"), "utf8")) as {
			runs: { steps: Step[] };
		};
		const restore = action.runs.steps.find((step) => step.uses?.startsWith("actions/cache/restore@"));
		const dependencyHash = "${{ hashFiles('pnpm-lock.yaml', 'pnpm-workspace.yaml') }}";
		expect(restore?.with?.key).toContain(dependencyHash);
		expect(restore?.with?.["restore-keys"]).toContain(dependencyHash);
	});
});
