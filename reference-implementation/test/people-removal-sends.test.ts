// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { sendsAtOrAfterRemoval } from "../server/people-removal-sends.ts";

test("selects only this person's sends at or after removal", () => {
	const sends = [
		{ subject_id: "a", attempted_at: "2026-01-01T00:00:00.999Z" },
		{ subject_id: "a", attempted_at: "2026-01-01T00:00:01.000Z" },
		{ subject_id: "a", attempted_at: "2026-01-01T00:00:02.000Z" },
		{ subject_id: "b", attempted_at: "2026-01-01T00:00:02.000Z" },
	];
	const removedAt = Date.parse("2026-01-01T00:00:01Z") / 1000;
	assert.deepEqual(sendsAtOrAfterRemoval(sends, "a", removedAt), sends.slice(1, 3));
	assert.deepEqual(sendsAtOrAfterRemoval(sends, "a", null), []);
	assert.deepEqual(sendsAtOrAfterRemoval(sends, undefined, removedAt), []);
});
