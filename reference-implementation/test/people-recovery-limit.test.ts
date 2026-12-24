// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** A recovery code is a way in of its own: it has its own limit, and a right code is always accepted. */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Browser } from "./helpers/people/browser.ts";
import { B_PASSWORD, type PeopleWorld, SIGN_IN_NAMES, startPeopleWorld } from "./helpers/people/world.ts";

const LIMIT = { max: 2, maxLocal: 12 };
const NAME = SIGN_IN_NAMES.B;
const WRONG_CODE = "AAAA-AAAA-AAAA-AAAA-AAAA";
const NEW_PASSWORD = "a password set with a recovery code";
let world: PeopleWorld;
let visitors = 0;

before(async () => {
	world = await startPeopleWorld({ appManagedPassword: true, signInLimit: LIMIT });
});

after(async () => {
	await world.close();
});

/** A browser at an address no other visitor uses. */
function newBrowser(): Browser {
	visitors += 1;
	return new Browser(world.asUrl, `203.0.113.${visitors}`);
}

const recover = (browser: Browser, recoveryCode: unknown, signInName: string = NAME) =>
	browser.send("/owner/recover", { newPassword: NEW_PASSWORD, recoveryCode, signInName });

/** Sends from new visitors until the server refuses one it never saw before, which is the total. */
async function useUpTotal(attempt: (browser: Browser) => Promise<number>): Promise<void> {
	for (let n = 0; n <= LIMIT.maxLocal; n += 1) {
		if ((await attempt(newBrowser())) === 429) return;
	}
	assert.fail("the total was never used up");
}

test("wrong recovery codes are limited apart from sign-in, and a right one is accepted at every limit", async () => {
	const owner = newBrowser();
	assert.equal(await owner.signIn(NAME, B_PASSWORD), 302);
	const { body } = await owner.send("/owner/recovery-code", { currentPassword: B_PASSWORD });

	const visitor = newBrowser();
	for (const name of [NAME, "nobody"]) assert.equal((await recover(visitor, WRONG_CODE, name)).status, 401);
	const refused = await recover(visitor, WRONG_CODE);
	assert.equal(refused.status, 429);
	assert.ok(Number(refused.retryAfter) > 0);
	assert.equal((await recover(newBrowser(), WRONG_CODE)).status, 401, "another visitor, for the same name");

	await useUpTotal(async (browser) => (await recover(browser, WRONG_CODE)).status);
	assert.equal(await newBrowser().signIn(NAME, B_PASSWORD), 302, "sign-in has its own count");
	await useUpTotal((browser) => browser.signIn(`nobody ${visitors}`, "wrong"));

	assert.equal((await recover(visitor, body?.recoveryCode)).status, 200);
	assert.equal((await recover(visitor, body?.recoveryCode)).status, 429, "a code works once");
	assert.equal(await visitor.signIn(NAME, NEW_PASSWORD), 302, "this browser is known now");
});
