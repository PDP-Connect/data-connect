// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A small file that exists only while the server prepares a large store before it listens. The server cannot answer
 * a health check then, so whatever starts it (the desktop app, the hosted supervisor and its console) reads this file
 * to tell the owner why "Starting" takes longer than usual. The file holds the sentence to show, so the wording lives
 * here and nowhere else.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** What the owner reads while a large store is prepared. Pinned by test/preparing-records-marker.test.ts. */
export const PREPARING_RECORDS_MESSAGE =
	"Preparing your records. This happens once and can take a minute.";

const DEFAULT_SUFFIX = ".preparing-records";

/**
 * Where the marker lives: `PDPP_REFERENCE_PREPARING_FILE` when set (the hosted supervisor sets it for the server and
 * the console), else next to the database file (the desktop app reads that path). Null for an in-memory database with
 * neither set.
 */
export function preparingRecordsMarkerPath(
	env: NodeJS.ProcessEnv,
	databasePath?: string | null,
): string | null {
	const configured = env.PDPP_REFERENCE_PREPARING_FILE?.trim();
	if (configured) {
		return configured;
	}
	if (!databasePath || databasePath === ":memory:") {
		return null;
	}
	return `${databasePath}${DEFAULT_SUFFIX}`;
}

export interface PreparingRecordsMarker {
	/** Remove a marker an earlier, interrupted start left behind. */
	clear(): void;
	start(): void;
	stop(): void;
}

/** Best effort: a marker that cannot be written only means the owner sees plain "Starting". */
export function createPreparingRecordsMarker(
	path: string | null,
): PreparingRecordsMarker {
	const remove = () => {
		if (path) {
			try {
				rmSync(path, { force: true });
			} catch {
				// Nothing to show or to clean.
			}
		}
	};
	return {
		clear: remove,
		start() {
			if (!path) {
				return;
			}
			try {
				mkdirSync(dirname(path), { recursive: true });
				writeFileSync(path, `${PREPARING_RECORDS_MESSAGE}\n`);
			} catch {
				// See above.
			}
		},
		stop: remove,
	};
}
