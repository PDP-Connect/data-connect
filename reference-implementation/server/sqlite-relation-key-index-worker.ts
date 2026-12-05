// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Worker thread for `startSqliteIndexWorker` (sqlite-relation-key-indexes.ts): opens the database on its own connection,
 * the way the server does (same driver package, same key), and builds the given indexes one at a time. Each build is
 * one atomic `CREATE INDEX`; it is never interrupted, because ending a thread inside it would leave the database lock
 * held. A `stop` message only keeps the next index from starting.
 */

import { parentPort, workerData } from "node:worker_threads";
import { openSqliteDatabase } from "./sqlite-encryption.ts";
import { SqliteDriver } from "./sqlite-driver.ts";
import type { SqliteWorkerBuildInput } from "./sqlite-relation-key-indexes.ts";

const input = workerData as SqliteWorkerBuildInput;
let stopRequested = false;
parentPort?.on("message", (message: { type?: string }) => {
	if (message.type === "stop") {
		stopRequested = true;
	}
});

const db = openSqliteDatabase(
	SqliteDriver,
	input.path,
	input.busyTimeoutMs,
	input.encryptionKey ? { encryptionKey: input.encryptionKey } : {},
);
try {
	for (const step of input.steps) {
		// Let a pending `stop` message arrive before each index.
		await new Promise<void>((resolve) => setImmediate(resolve));
		if (stopRequested) {
			break;
		}
		try {
			if (step.drop) {
				db.exec(`DROP INDEX IF EXISTS ${step.name}`);
			}
			db.exec(step.sql);
			parentPort?.postMessage({ field: step.field, type: "built" });
		} catch (error) {
			parentPort?.postMessage({
				error: error instanceof Error ? error.message : String(error),
				field: step.field,
				type: "failed",
			});
		}
	}
} finally {
	db.close();
	// The `stop` listener keeps the thread alive until the port is closed.
	parentPort?.close();
}
