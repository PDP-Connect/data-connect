// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A count names the kind mid-sentence: a leading "Your" or "The" is dropped and a plain capitalized first
 * word is lowered — but never a brand or service name, and never an all-caps acronym. The Whole Foods page
 * reads Amazon's account as "1 amazon account for Whole Foods"; the brand keeps its capitals. Brand names
 * are the display names of every shipped connector, read from the real vendored manifests, never a list
 * spelled out here.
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

/** Every shipped connector's display name: the brand words a kind sentence never lowers. */
const BRAND_NAMES: readonly string[] = readdirSync(MANIFESTS_DIR)
	.map((entry) => shippedManifest(entry).display_name?.trim())
	.filter((name): name is string => Boolean(name));

function shippedStreams(connector: string): readonly StreamManifestEntry[] {
	return shippedManifest(connector).streams ?? [];
}

/** The phrase the page shows: the count beside the noun, exactly as `gapDetailSentences` assembles it. */
const countLine = (name: string, count: number, words: Words) =>
	`${count} ${countNoun(name, count, words)}`;

test("the Whole Foods account stream keeps the Amazon brand", () => {
	const words: Words = {
		serviceName: "Whole Foods",
		streams: shippedStreams("wholefoods"),
		brands: BRAND_NAMES,
	};
	assert.equal(countLine("profile", 1, words), "1 Amazon account");
	// The reported label verbatim: only plain words are ever lowered.
	const reported = [
		{
			name: "profile",
			display: { label: "Your Amazon account for Whole Foods" },
		},
	] as unknown as readonly StreamManifestEntry[];
	assert.equal(
		countLine("profile", 1, { ...words, streams: reported }),
		"1 Amazon account for Whole Foods",
	);
});

test("a Gmail message is a plain word and reads as one", () => {
	assert.equal(
		countLine("messages", 1, {
			serviceName: "Gmail",
			streams: shippedStreams("gmail"),
			brands: BRAND_NAMES,
		}),
		"1 message",
	);
});

test("USAA keeps its name, and an acronym no service carries keeps its caps", () => {
	assert.equal(
		countLine("transactions", 1, {
			serviceName: "USAA",
			streams: shippedStreams("usaa"),
			brands: BRAND_NAMES,
		}),
		"1 USAA transaction",
	);
	const keys = [
		{ name: "api_keys", display: { label: "Your API keys" } },
	] as unknown as readonly StreamManifestEntry[];
	assert.equal(
		countLine("api_keys", 1, {
			serviceName: "USAA",
			streams: keys,
			brands: BRAND_NAMES,
		}),
		"1 API key",
	);
});

test("Google Takeout photos keep Google", () => {
	assert.equal(
		countLine("photos", 1, {
			serviceName: "Google Takeout",
			streams: shippedStreams("google_takeout"),
			brands: BRAND_NAMES,
		}),
		"1 Google photos and video",
	);
});

test("Apple Photos photos read naturally", () => {
	assert.equal(
		countLine("photos", 1, {
			serviceName: "Apple Photos",
			streams: shippedStreams("apple_photos"),
			brands: BRAND_NAMES,
		}),
		"1 exported photos and video",
	);
});
