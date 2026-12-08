// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	digestPostgresBootstrapSourceGraph,
	postgresBootstrapSourceFileList,
} from "../scripts/postgres-test-template.ts";

test("template source identity includes the transitive PostgreSQL bootstrap graph", async () => {
	const rootDir = join(dirname(fileURLToPath(import.meta.url)), "..");
	const entry = join(rootDir, "server", "postgres-storage.ts");
	const files = new Set(
		(await postgresBootstrapSourceFileList(entry)).map((file) =>
			relative(rootDir, file),
		),
	);
	for (const modulePath of [
		"server/postgres-storage.ts",
		"server/postgres-migration-ledger.ts",
		"server/connector-id-rename-migration.ts",
		"server/retired-source-field-migration.ts",
		"server/postgres-bootstrap-fingerprint.ts",
	]) {
		assert.ok(
			files.has(modulePath),
			`bootstrap source graph includes ${modulePath}`,
		);
	}

	const root = mkdtempSync(join(tmpdir(), "postgres-bootstrap-source-"));
	try {
		const entryFile = join(root, "postgres-storage.ts");
		const migrationFile = join(root, "migrations", "index.ts");
		const nestedFile = join(root, "migrations", "ledger.ts");
		mkdirSync(join(root, "migrations"));
		writeFileSync(entryFile, 'import "./migrations/index.ts";\n');
		writeFileSync(migrationFile, 'export * from "./ledger.ts";\n');
		writeFileSync(nestedFile, "export const migrationVersion = 1;\n");

		const before = await digestPostgresBootstrapSourceGraph(entryFile, root);
		writeFileSync(nestedFile, "export const migrationVersion = 2;\n");
		const after = await digestPostgresBootstrapSourceGraph(entryFile, root);

		assert.notEqual(
			after,
			before,
			"editing a transitive migration source changes template identity",
		);
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
});
