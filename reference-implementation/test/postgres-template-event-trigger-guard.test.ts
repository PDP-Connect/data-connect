// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(
	fileURLToPath(new URL("../../", import.meta.url)),
);
// Split the GUC name so this guard does not match its own source file.
const eventTriggerSetting = "event" + "_" + "triggers";
const allowedPaths = new Set([
	"reference-implementation/scripts/postgres-test-template.ts",
	"reference-implementation/server/postgres-bootstrap-fingerprint.ts",
	"reference-implementation/test/postgres-template-startup-bootstrap.postgres.test.ts",
]);

function grepPathsWithEventTriggerSetting(
	paths: string[],
	{
		cwd,
		includeUntracked = false,
	}: { cwd: string; includeUntracked?: boolean },
): string[] {
	try {
		const output = execFileSync(
			"git",
			[
				"grep",
				"-l",
				"-I",
				"-i",
				...(includeUntracked ? ["--untracked", "--exclude-standard"] : []),
				"-e",
				eventTriggerSetting,
				"--",
				...paths,
			],
			{
				cwd,
				encoding: "utf8",
			},
		);
		return output.split("\n").filter(Boolean);
	} catch (error) {
		if ((error as NodeJS.ErrnoException & { status?: number }).status === 1) {
			return [];
		}
		throw error;
	}
}

function findForbiddenEventTriggerReferences(paths: string[]): string[] {
	return paths.filter((path) => !allowedPaths.has(path)).sort();
}

test("the repository forbids disabling PostgreSQL event triggers outside the bootstrap probe", () => {
	const violations = findForbiddenEventTriggerReferences(
		grepPathsWithEventTriggerSetting(["."], {
			cwd: repositoryRoot,
			includeUntracked: true,
		}),
	);
	assert.deepEqual(
		violations,
		[],
		[
			`Do not disable the ${eventTriggerSetting} setting in another test: it suppresses the schema-generation marker and lets startup skip required bootstrap.`,
			...violations,
		].join("\n"),
	);
});

test("the repository scan reports untracked uses outside the bootstrap allowlist", () => {
	const directory = mkdtempSync(join(tmpdir(), "pdpp-event-trigger-guard-"));
	const allowedPath =
		"reference-implementation/scripts/postgres-test-template.ts";
	const unexpectedPath =
		"reference-implementation/test/unexpected-schema-test.test.ts";
	const allowedFilePath = join(directory, allowedPath);
	const unexpectedFilePath = join(directory, unexpectedPath);
	try {
		execFileSync("git", ["init", "--quiet", "--initial-branch=main"], {
			cwd: directory,
		});
		mkdirSync(join(directory, "reference-implementation/scripts"), {
			recursive: true,
		});
		mkdirSync(join(directory, "reference-implementation/test"), {
			recursive: true,
		});
		writeFileSync(allowedFilePath, `const setting = "${eventTriggerSetting}";`);
		writeFileSync(
			unexpectedFilePath,
			`await client.query("SET ${eventTriggerSetting} = off");`,
		);
		execFileSync("git", ["add", allowedPath], { cwd: directory });
		assert.deepEqual(
			findForbiddenEventTriggerReferences(
				grepPathsWithEventTriggerSetting(["."], {
					cwd: directory,
					includeUntracked: true,
				}),
			),
			[unexpectedPath],
		);
	} finally {
		rmSync(directory, { force: true, recursive: true });
	}
});
