// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A browser that signed in before keeps an allowance of its own at the sign-in
 * limit. These tests say which browsers have one, and when it ends.
 */

import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { Browser } from "./helpers/people/browser.ts";
import { B_PASSWORD, type PeopleWorld, SIGN_IN_NAMES, startPeopleWorld } from "./helpers/people/world.ts";

const LIMIT = { max: 2, maxLocal: 60 };
const NAME = SIGN_IN_NAMES.B;
let world: PeopleWorld;
let password = B_PASSWORD;
let visitors = 0;
/** Stays signed in, so each test can start with a new password. */
let settings: Browser;

before(async () => {
	world = await startPeopleWorld({ appManagedPassword: true, signInLimit: LIMIT });
	settings = await signedInBrowser();
});

after(async () => {
	await world.close();
});

beforeEach(async () => {
	assert.equal(await changePassword(settings), 204);
});

/** A browser at an address no other visitor uses. */
function newBrowser(cookies: Iterable<readonly [string, string]> = []): Browser {
	visitors += 1;
	return new Browser(world.asUrl, `203.0.113.${visitors}`, cookies);
}

async function signedInBrowser(): Promise<Browser> {
	const browser = newBrowser();
	assert.equal(await browser.signIn(NAME, password), 302);
	assert.equal(browser.marks.length, 1);
	return browser;
}

async function changePassword(browser: Browser): Promise<number> {
	const newPassword = `password ${visitors} chosen by person b`;
	visitors += 1;
	const { status } = await browser.send("/owner/password/change", { currentPassword: password, newPassword });
	if (status === 204) password = newPassword;
	return status;
}

/** Wrong passwords for the name, until only a browser with an allowance of its own is answered. */
async function spendNameAllowance(): Promise<void> {
	for (let n = 0; n < LIMIT.max; n += 1) assert.equal(await newBrowser().signIn(NAME, `wrong ${n}`), 401);
	assert.equal(await newBrowser().signIn(NAME, password), 429);
}

test("a new password ends every browser's allowance but that of the browser that set it", async () => {
	const here = await signedInBrowser();
	const other = await signedInBrowser();
	const earlier = here.marks;
	assert.equal(await changePassword(here), 204);
	settings = here;

	await spendNameAllowance();
	assert.equal(await newBrowser(other.marks).signIn(NAME, password), 429, "another browser");
	assert.equal(await newBrowser(earlier).signIn(NAME, password), 429, "this browser's earlier mark");
	assert.equal(await newBrowser(here.marks).signIn(NAME, password), 302, "this browser");
});

test("the browser that uses a recovery code has an allowance under the new password", async () => {
	const made = await settings.send("/owner/recovery-code", { currentPassword: password });
	const browser = newBrowser();
	const newPassword = "a password set with a recovery code";
	const recovered = await browser.send("/owner/recover", { newPassword, recoveryCode: made.body?.recoveryCode, signInName: NAME });
	assert.equal(recovered.status, 200);
	password = newPassword;

	await spendNameAllowance();
	assert.equal(await browser.signIn(NAME, password), 302);
	settings = browser;
});

test("a signed-in browser without a mark gets one at the next account view", async () => {
	const browser = await signedInBrowser();
	browser.forgetMarks();
	assert.equal((await browser.send("/owner/sessions?view=account")).status, 200);
	const { marks } = browser;
	assert.equal(marks.length, 1);
	await browser.send("/owner/sessions?view=account");
	assert.deepEqual(browser.marks, marks, "a mark that is good stays");

	await spendNameAllowance();
	assert.equal(await newBrowser(marks).signIn(NAME, password), 302);

	const stranger = newBrowser();
	assert.equal((await stranger.send("/owner/sessions?view=account")).status, 401);
	assert.equal(stranger.marks.length, 0);
});

test("signing browsers out ends their allowance, and a browser still signed in gets a new one", async () => {
	const ref = async (browser: Browser) => (await browser.send("/owner/sessions?view=account")).body?.sessionRef;
	for (const [path, staysSignedIn] of [
		[async () => "/owner/sessions/revoke-others", true],
		[async (lost: Browser) => `/owner/sessions/${await ref(lost)}/revoke`, true],
		[async () => "/owner/sessions/revoke-all", false],
	] as const) {
		assert.equal(await changePassword(settings), 204);
		const here = await signedInBrowser();
		const lost = await signedInBrowser();
		const earlier = [...here.marks, ...lost.marks];
		const action = await path(lost);
		assert.equal((await here.send(action, {})).status, 204);
		settings = staysSignedIn ? here : await signedInBrowser();

		await spendNameAllowance();
		for (const mark of earlier) assert.equal(await newBrowser([mark]).signIn(NAME, password), 429, action);
		for (const [browser, status] of [[here, staysSignedIn ? 200 : 401], [lost, 401]] as const) {
			browser.forgetMarks();
			assert.equal((await browser.send("/owner/sessions?view=account")).status, status);
			assert.equal(await newBrowser(browser.marks).signIn(NAME, password), status === 200 ? 302 : 429);
		}
	}
});

test("signing out a device that is already signed out keeps every browser's allowance", async () => {
	const here = await signedInBrowser();
	const lost = await signedInBrowser();
	const { body } = await lost.send("/owner/sessions?view=account");
	const signOut = `/owner/sessions/${body?.sessionRef}/revoke`;
	assert.equal((await here.send(signOut, {})).status, 204);
	here.forgetMarks();
	await here.send("/owner/sessions?view=account");
	const { marks } = here;
	assert.equal(marks.length, 1);
	assert.notEqual((await here.send(signOut, {})).status, 204);

	await spendNameAllowance();
	assert.equal(await newBrowser(marks).signIn(NAME, password), 302);
	settings = here;
});

test("a known browser can change the password while its address has no attempts left", async () => {
	const browser = await signedInBrowser();
	for (let n = 0; n < LIMIT.max; n += 1) assert.equal(await browser.signIn("nobody", `wrong ${n}`), 401);
	assert.equal(await browser.signIn("nobody", "wrong"), 429);

	const { marks } = browser;
	browser.forgetMarks();
	assert.equal(await changePassword(browser), 429);
	for (const [name, value] of marks) browser.cookies.set(name, value);
	assert.equal(await changePassword(browser), 204);
	settings = browser;
});
