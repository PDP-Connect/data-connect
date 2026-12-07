// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A count names the kind mid-sentence: a leading "Your" or "The" is dropped and a plain capitalized first
 * word is lowered — but never a whole brand name at the start of the label, never a brand word that is a
 * proper noun on its own ("Amazon", "Google", "USAA"), and never an all-caps acronym. A common word that
 * merely appears inside some connector's name ("Messages" in "Google Messages (via gmcli)") never
 * capitalises another connector's kind. The shipped wholefoods manifest labels its account stream "Your
 * Amazon account", so the count reads "1 Amazon account"; an owner-specific "... for Whole Foods" suffix
 * is not a shipped declaration, and the manifests are the only source here — brand names are the display
 * names of every shipped connector, read from the real vendored manifests, never a list spelled out here.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import type { StreamManifestEntry } from "@pdpp/display";
import { countNoun, type Words } from "./not-copied-words.ts";

const MANIFESTS_DIR = new URL(
	"../../../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/",
	import.meta.url,
);

function shippedManifest(connector: string): {
	display_name?: string;
	streams?: StreamManifestEntry[];
} {
	return JSON.parse(
		readFileSync(new URL(`${connector}/manifest.json`, MANIFESTS_DIR), "utf8"),
	);
}

/** Every shipped connector's display name: the brand names a kind sentence reads from. */
const BRAND_NAMES: readonly string[] = readdirSync(MANIFESTS_DIR)
	.map((entry) => shippedManifest(entry).display_name?.trim())
	.filter((name): name is string => Boolean(name));

function shippedStreams(connector: string): readonly StreamManifestEntry[] {
	return shippedManifest(connector).streams ?? [];
}

/** The words exactly as the source page builds them: the service, its shipped streams, every brand name. */
function wordsFor(connector: string): Words {
	return {
		serviceName: shippedManifest(connector).display_name,
		streams: shippedStreams(connector),
		brands: BRAND_NAMES,
	};
}

/** The phrase the page shows: the count beside the noun, exactly as `gapDetailSentences` assembles it. */
const countLine = (name: string, count: number, words: Words) =>
	`${count} ${countNoun(name, count, words)}`;

test("the Whole Foods account stream keeps the Amazon brand", () => {
	// The shipped wholefoods manifest says "Your Amazon account"; Amazon is a whole brand name in context.
	assert.equal(countLine("profile", 1, wordsFor("wholefoods")), "1 Amazon account");
});

test("a common word from another connector's name stays an ordinary word", () => {
	// "Messages" is an ordinary word inside "Google Messages (via gmcli)"; it never capitalises Gmail's kind.
	const gmail = wordsFor("gmail");
	assert.equal(countLine("messages", 1, gmail), "1 message");
	assert.equal(countLine("messages", 3, gmail), "3 messages");
	// GroupMe reads the same way: ordinary words lower, the GroupMe name keeps its case.
	const groupMe = wordsFor("groupme");
	assert.equal(countLine("group_messages", 3, groupMe), "3 messages from your GroupMe groups");
	assert.equal(countLine("groups", 1, groupMe), "1 GroupMe group");
	assert.equal(countLine("attachments", 3, groupMe), "3 GroupMe attachments");
});

test("a kind that ends in the service's own name still takes a singular", () => {
	// "Your Google contacts" ends in the whole service name, but one item is one contact, not one contacts.
	assert.equal(countLine("people", 1, wordsFor("google_contacts")), "1 Google contact");
});

test("USAA keeps its name", () => {
	assert.equal(countLine("transactions", 1, wordsFor("usaa")), "1 USAA transaction");
});

test("an acronym no service carries keeps its caps", () => {
	// Slack's "DM read states": DM is not part of the service name, and no brand rule touches it.
	const slack = wordsFor("slack");
	assert.equal(countLine("dm_read_states", 1, slack), "1 DM read state");
	assert.equal(countLine("dm_read_states", 3, slack), "3 DM read states");
});

test("Google Takeout photos keep Google", () => {
	assert.equal(countLine("photos", 1, wordsFor("google_takeout")), "1 Google photos and video");
});

test("Apple Photos photos read naturally", () => {
	assert.equal(countLine("photos", 1, wordsFor("apple_photos")), "1 exported photos and video");
});