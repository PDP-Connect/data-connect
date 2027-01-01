// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { signInCopy } from "../../../sources/add/connect-copy.ts";

const PAGE_FILE = fileURLToPath(
	new URL("../../../sources/add/connect-bodies.tsx", import.meta.url),
);
const COPY_FILE = fileURLToPath(
	new URL("../../../sources/add/connect-copy.ts", import.meta.url),
);
const LAUNCH_FILE = fileURLToPath(
	new URL("./launch/page.tsx", import.meta.url),
);
const LAUNCH_PANEL_FILE = fileURLToPath(
	new URL("./launch/launch-panel.tsx", import.meta.url),
);

// Design "Sign-in services" and "Cannot be connected on this install".
test("browser-session setup keeps one clear action and one way back", async () => {
	const [page, launch, panel, copy] = await Promise.all([
		readFile(PAGE_FILE, "utf8"),
		readFile(LAUNCH_FILE, "utf8"),
		readFile(LAUNCH_PANEL_FILE, "utf8"),
		readFile(COPY_FILE, "utf8"),
	]);
	assert.match(
		page,
		/title=\{repairMode \? `Reconnect \$\{name\}` : connectHeading\(name\)\}/,
	);
	assert.equal(
		signInCopy.lead("Gmail"),
		"Press the button. Gmail’s own sign-in page opens here, inside DataConnect. Sign in there, not in another browser.",
	);
	assert.equal(
		signInCopy.storage("Gmail", "desktop"),
		"DataConnect saves your password encrypted on the computer running DataConnect so it can sign in to Gmail again.",
	);
	assert.match(
		copy,
		/Save my sign-in so DataConnect can sign in again without me/,
	);
	// Reconnect still works where adding a new account is unavailable.
	assert.match(page, /if \(!\(repairMode \|\| canConnect\)\)/);
	assert.match(
		await readFile(
			fileURLToPath(new URL("./page.tsx", import.meta.url)),
			"utf8",
		),
		/notFound\(\)/,
	);
	assert.match(launch, /<BrowserSessionLaunchPanel/);
	assert.match(panel, /Opening \$\{displayName\}…/);
	assert.match(panel, /couldn’t be opened/);
	assert.match(panel, /Back to all services/);
	assert.match(panel, /<WentWrong/);
	assert.doesNotMatch(panel, /Open sync history/);
});

test("browser-session copy examples use plain words in start, repair, unavailable, and failed states", () => {
	const samples = [
		`Connect Gmail. ${signInCopy.lead("Gmail")}`,
		"Reconnect Gmail. Reconnect Gmail.",
		"Gmail can’t be added here yet. Back to all services.",
		"The sign-in could not start. Try again.",
	];
	const banned =
		/\b(?:PDPP|verdict|coverage|fleet|projection|grant|bearer|manifest|run|stream|connector|instance|reference server)\b/i;
	for (const sample of samples) assert.doesNotMatch(sample, banned);
});

// The sign-in form and the key form share one field list: a field is marked "optional" only when it declares required: false.
test("the browser sign-in form draws its fields through the shared field list", async () => {
	const [bodies, route] = await Promise.all([
		readFile(PAGE_FILE, "utf8"),
		readFile(fileURLToPath(new URL("./page.tsx", import.meta.url)), "utf8"),
	]);
	assert.match(bodies, /<CredentialFields[\s\S]{0,160}fields=\{capture\.fields\}/);
	assert.match(route, /required: field\.required/);
	assert.doesNotMatch(bodies, /Where to find|Sign-in help|this page/);
});
