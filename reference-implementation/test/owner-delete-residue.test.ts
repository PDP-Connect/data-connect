// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** What an owner's delete of one record leaves outside the rows themselves: freed disk space and stored vectors. */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { configureSemanticBackend } from "../server/search-semantic.ts";
import {
	BACKENDS,
	type Harness,
	ownerClient,
	STREAM,
	skipUnavailable,
	withOwnerDeleteHarness,
} from "./helpers/owner-delete-harness.ts";

const TIME = "2026-03-01T00:00:00Z";
const BODY_MARKER = "zd4qxvbodymarker";
const FILE_MARKER = "fl8qxvfilemarker";

function line(id: string, body: string) {
	return JSON.stringify({
		data: { body, id, sortkey: "a", time: TIME },
		key: id,
	});
}

/** The raw bytes of the database file and of its write-ahead log hold `marker`. */
function onDisk(path: string, marker: string): boolean {
	return [path, `${path}-wal`].some(
		(file) => existsSync(file) && readFileSync(file).includes(marker),
	);
}

test("an owner delete clears the content from the database file and its write-ahead log (sqlite)", async () => {
	const directory = mkdtempSync(join(tmpdir(), "owner-delete-disk-"));
	const path = join(directory, "pdpp.sqlite");
	try {
		await withOwnerDeleteHarness(
			"sqlite",
			async (harness) => {
				const app = await ownerClient(harness);
				// Both are larger than a page, so they also occupy overflow pages that the delete frees whole.
				await app.sync([
					line("r1", `${BODY_MARKER} `.repeat(1500)),
					line("r2", "stays"),
				]);
				await app.upload("r1", `${FILE_MARKER} `.repeat(1500));
				await harness.drain();
				await harness.sql("PRAGMA wal_checkpoint(TRUNCATE)");
				assert.ok(
					onDisk(path, BODY_MARKER) && onDisk(path, FILE_MARKER),
					"stored before the delete",
				);

				assert.equal(await app.delete("r1"), 204);
				await harness.drain();
				await harness.sql("PRAGMA wal_checkpoint(TRUNCATE)");
				assert.equal(
					onDisk(path, BODY_MARKER),
					false,
					"the body is still on disk",
				);
				assert.equal(
					onDisk(path, FILE_MARKER),
					false,
					"the file is still on disk",
				);
			},
			{ dbPath: path },
		);
	} finally {
		rmSync(directory, { force: true, recursive: true });
	}
});

async function storedVectors(harness: Harness, id: string): Promise<number> {
	let total = 0;
	const tables =
		harness.backend === "postgres"
			? ["semantic_search_blob"]
			: (
					await harness.sql<{ name: string }>(
						"SELECT name FROM sqlite_master WHERE name IN ('semantic_search_blob', 'semantic_search_rowid', 'semantic_search_vec')",
					)
				).map((row) => row.name);
	for (const table of tables) {
		const [row] = await harness.sql<{ n: number | string }>(
			`SELECT COUNT(*) AS n FROM ${table} WHERE connector_instance_id = ? AND record_key = ?`,
			[harness.instanceId, id],
		);
		total += Number(row?.n);
	}
	return total;
}

for (const backend of BACKENDS) {
	test(`an owner delete removes stored vectors when no meaning index backend is configured (${backend})`, {
		skip: skipUnavailable(backend),
	}, async () => {
		await withOwnerDeleteHarness(backend, async (harness) => {
			const app = await ownerClient(harness);
			await app.sync([
				line("r1", "a sentence to embed"),
				line("r2", "another sentence"),
			]);
			await harness.drain();
			assert.ok(
				(await storedVectors(harness, "r1")) > 0,
				`no vectors were made for ${STREAM}`,
			);

			// The install ran with a backend earlier and has none now.
			configureSemanticBackend(null);
			assert.equal(await app.delete("r1"), 204);
			await harness.drain();
			assert.equal(await storedVectors(harness, "r1"), 0);
			assert.ok(
				(await storedVectors(harness, "r2")) > 0,
				"another record keeps its vectors",
			);
		});
	});
}
