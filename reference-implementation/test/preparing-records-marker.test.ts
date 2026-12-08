// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The note a large store leaves while it is prepared before the server listens. The desktop app and the hosted console
 * show its sentence while they wait, so the words are pinned here: change them only on purpose.
 */

import assert from "node:assert/strict";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	createPreparingRecordsMarker,
	PREPARING_RECORDS_MESSAGE,
	preparingRecordsMarkerPath,
} from "../server/preparing-records-marker.ts";

test("the sentence the owner reads is pinned", () => {
	assert.equal(
		PREPARING_RECORDS_MESSAGE,
		"Preparing your records. This happens once and can take a minute.",
	);
});

test("the note sits next to the database unless the supervisor names a file", () => {
	assert.equal(
		preparingRecordsMarkerPath({}, "/data/pdpp.sqlite"),
		"/data/pdpp.sqlite.preparing-records",
	);
	assert.equal(
		preparingRecordsMarkerPath(
			{ PDPP_REFERENCE_PREPARING_FILE: " /run/preparing " },
			"/data/pdpp.sqlite",
		),
		"/run/preparing",
	);
	assert.equal(preparingRecordsMarkerPath({}, ":memory:"), null);
	assert.equal(preparingRecordsMarkerPath({}, null), null);
});

test("the note holds the sentence while the build runs, and is gone after; a stale one is cleared", () => {
	const dir = mkdtempSync(join(tmpdir(), "pdpp-marker-"));
	try {
		const path = join(dir, "nested", "pdpp.sqlite.preparing-records");
		const marker = createPreparingRecordsMarker(path);
		marker.start();
		assert.equal(readFileSync(path, "utf8"), `${PREPARING_RECORDS_MESSAGE}\n`);
		marker.stop();
		assert.equal(existsSync(path), false);
		writeFileSync(join(dir, "stale"), "left by a crash");
		createPreparingRecordsMarker(join(dir, "stale")).clear();
		assert.equal(existsSync(join(dir, "stale")), false);
		// No path (in-memory database): nothing to write, nothing thrown.
		createPreparingRecordsMarker(null).start();
	} finally {
		rmSync(dir, { recursive: true });
	}
});
