// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The sign-in page on an install with two people asks for a sign-in name and a password. */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;

before(async () => {
	world = await startPeopleWorld();
});

after(async () => {
	await world.close();
});

test("with two people the sign-in page labels a sign-in name and a password", async () => {
	const html = await (await fetch(`${world.asUrl}/owner/login`)).text();
	assert.match(html, /<label[^>]*for="hosted-ui-sign-in-name"[^>]*>Sign-in name<\/label>/);
	assert.match(html, /<label[^>]*for="hosted-ui-password"[^>]*>Password<\/label>/);
});
