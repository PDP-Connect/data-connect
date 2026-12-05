#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * build-relation-key-indexes
 *
 * "Build now" for the PostgreSQL relationship-key indexes (what they are: server/relation-key-index-declarations.ts).
 * A running server builds the same indexes by itself in the background, once after start-up and again when a
 * connector's declared set changes; use this on a large install to build them at a moment you choose, to see what
 * the server would build, or when the server skipped a build and said why (low disk, open transactions).
 *
 * It calls the server's own build core (server/postgres-relation-key-indexes.ts), so it has the same guarantees: one
 * index at a time with `CREATE INDEX CONCURRENTLY` on its own connection, one advisory lock across every process,
 * a free-space check before each build, an invalid or differently defined index dropped and rebuilt, and the
 * partial index dropped on cancel (Ctrl-C or SIGTERM) or failure. Unlike the server it waits as long as open
 * transactions last (no lock timeout), and it reports before it builds.
 *
 * Authorization is by direct database access: possession of `PDPP_DATABASE_URL` (or `DATABASE_URL`). The default is a
 * report that changes nothing; `--apply` builds.
 *
 * Usage (from the repository root):
 *   PDPP_DATABASE_URL=postgres://... npm run build:relation-key-indexes --workspace=reference-implementation
 *   PDPP_DATABASE_URL=postgres://... npm run build:relation-key-indexes --workspace=reference-implementation -- \
 *     --apply [--field=message_id] [--data-dir=/path/on/the/database/volume] [--headroom-percent=200] \
 *     [--deadline-minutes=N]
 *
 * `--deadline-minutes` cancels an index build that runs longer than that (default: none). `--field` (repeatable) limits the run to the named foreign keys. `--data-dir` is where free space is measured: any
 * path on the database's data volume (default `PDPP_PG_DISK_PATH`, else the server's `data_directory` setting, which
 * this command can read only on the database host or with that volume mounted at the same path).
 *
 * Exit codes: 0 every selected index is built (or this was a report), 1 a build failed, 2 skipped or refused (disk
 * headroom, another run, free space not measurable, an unknown field), 130 cancelled.
 */

import process from "node:process";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { buildPostgresRelationKeyIndexes } from "../server/postgres-relation-key-indexes.ts";

async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			apply: { default: false, type: "boolean" },
			"data-dir": { type: "string" },
			"deadline-minutes": { type: "string" },
			field: { multiple: true, type: "string" },
			"headroom-percent": { type: "string" },
		},
	});
	const databaseUrl =
		process.env.PDPP_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim();
	if (!databaseUrl) {
		console.error(
			"Set PDPP_DATABASE_URL (or DATABASE_URL) to the PostgreSQL database.",
		);
		process.exit(2);
	}
	const headroomPercent =
		values["headroom-percent"] === undefined
			? undefined
			: Number(values["headroom-percent"]);
	if (
		headroomPercent !== undefined &&
		!(Number.isFinite(headroomPercent) && headroomPercent >= 0)
	) {
		console.error("--headroom-percent must be a number of at least 0.");
		process.exit(2);
	}
	const deadlineMinutes =
		values["deadline-minutes"] === undefined
			? null
			: Number(values["deadline-minutes"]);
	if (
		deadlineMinutes !== null &&
		!(Number.isFinite(deadlineMinutes) && deadlineMinutes > 0)
	) {
		console.error("--deadline-minutes must be a number above 0.");
		process.exit(2);
	}
	const controller = new AbortController();
	for (const signal of ["SIGINT", "SIGTERM"] as const) {
		process.once(signal, () => controller.abort());
	}
	const { exitCode } = await buildPostgresRelationKeyIndexes({
		apply: values.apply,
		dataDir: values["data-dir"] ?? null,
		databaseUrl,
		fields: values.field?.flatMap((field) => field.split(",")) ?? [],
		// The command has no deadline unless asked: Ctrl-C stops it. The server's background build has one.
		deadlineMs: deadlineMinutes === null ? null : deadlineMinutes * 60_000,
		...(headroomPercent === undefined ? {} : { headroomPercent }),
		lockTimeoutMs: 0,
		log: (line) => console.log(line),
		signal: controller.signal,
	});
	process.exit(exitCode);
}

const invokedAsScript = process.argv[1]
	? import.meta.url === pathToFileURL(process.argv[1]).href
	: false;
if (invokedAsScript) {
	await main();
}
