// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A failed attempt costs about the same whether the name is unknown, or the
 * name is the owner whose password comes from the environment, or the name is
 * a person with an app-held password. Measured as the ratio of medians, never
 * as a wait, so it does not depend on a fast machine.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { SIGN_IN_NAMES, startPeopleWorld } from "./helpers/people/world.ts";

async function attempt(asUrl: string, signInName: string | undefined, password: string) {
	const started = process.hrtime.bigint();
	const response = await fetch(`${asUrl}/owner/login`, {
		body: JSON.stringify(signInName === undefined ? { password } : { password, signInName }),
		headers: { Accept: "application/json", "Content-Type": "application/json" },
		method: "POST",
		redirect: "manual",
	});
	await response.text();
	return {
		micros: Number((process.hrtime.bigint() - started) / 1000n),
		setsSession: response.headers
			.getSetCookie()
			.some((entry) => entry.startsWith("pdpp_owner_session=")),
		status: response.status,
	};
}

const median = (values: number[]) =>
	[...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;

test("a failed attempt costs about the same for an unknown name, the owner's name and another person's name", async () => {
	const world = await startPeopleWorld();
	try {
		// Warm up: the first failed attempt of a process builds the stand-in verifier.
		await attempt(world.asUrl, "warm-up-name", "warm-up password");
		const samples: Record<string, number[]> = { owner: [], other: [], unknown: [] };
		for (let round = 0; round < 9; round += 1) {
			samples.unknown?.push(
				(await attempt(world.asUrl, `nobody-${round}`, "a wrong password here")).micros,
			);
			samples.owner?.push(
				(await attempt(world.asUrl, SIGN_IN_NAMES.A, "a wrong password here")).micros,
			);
			samples.other?.push(
				(await attempt(world.asUrl, SIGN_IN_NAMES.B, "a wrong password here")).micros,
			);
		}
		const [unknown, owner, other] = [
			median(samples.unknown ?? []),
			median(samples.owner ?? []),
			median(samples.other ?? []),
		];
		assert.ok(unknown > 0 && owner > 0 && other > 0);
		for (const [label, value] of [
			["owner", owner],
			["other", other],
		] as const) {
			const ratio = value / unknown;
			assert.ok(
				ratio > 0.4 && ratio < 2.5,
				`${label} vs unknown median ratio ${ratio.toFixed(2)} (unknown ${unknown}us, ${label} ${value}us)`,
			);
		}
	} finally {
		await world.close();
	}
});
