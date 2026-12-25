// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The ratchet itself. `judge` decides whether a people test's outcome agrees
 * with its manifest entry; these cases pin that it fails the build when a
 * known-red test starts passing, when it goes red for the wrong reason, and
 * when a guard stops holding.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
	judge,
	loadPeopleTestManifest,
	type Outcome,
	type PeopleTestEntry,
} from "./helpers/people/known-red.ts";

const red: PeopleTestEntry = {
	failsWith: "reads A's records",
	file: "x.test.ts",
	reason: "r",
	slice: "S2",
	status: "known_red",
};
const guard: PeopleTestEntry = {
	file: "x.test.ts",
	reason: "r",
	slice: "S2",
	status: "green_guard",
};
const passed: Outcome = { kind: "passed" };
const failed = (error: unknown): Outcome => ({ error, kind: "failed" });
const assertionFailure = (message: string) =>
	new assert.AssertionError({ message });

test("known_red that fails for its stated reason is accepted", () => {
	assert.equal(
		judge("t", red, failed(assertionFailure("B reads A's records"))),
		null,
	);
});

test("known_red that starts passing fails the build and names the slice to flip", () => {
	const problem = judge("t", red, passed);
	assert.match(problem ?? "", /now PASSES/);
	assert.match(problem ?? "", /S2/);
	assert.match(problem ?? "", /flip this entry to green_guard/);
});

test("known_red that fails for another assertion is rejected", () => {
	assert.match(
		judge("t", red, failed(assertionFailure("something else"))) ?? "",
		/not for the stated reason/,
	);
});

test("known_red that throws a non-assertion error is rejected as a broken harness", () => {
	assert.match(
		judge("t", red, failed(new TypeError("x is undefined"))) ?? "",
		/harness is broken/,
	);
	assert.match(
		judge("t", red, failed(new Error("ECONNREFUSED"))) ?? "",
		/wrong reason/,
	);
});

test("known_red without failsWith is rejected", () => {
	const withoutReason: PeopleTestEntry = {
		file: red.file,
		reason: red.reason,
		slice: red.slice,
		status: red.status,
	};
	assert.match(
		judge("t", withoutReason, failed(assertionFailure("x"))) ?? "",
		/needs failsWith/,
	);
});

test("green_guard passes when the protection holds and fails when it stops holding", () => {
	assert.equal(judge("t", guard, passed), null);
	assert.match(
		judge("t", guard, failed(assertionFailure("B read A's record"))) ?? "",
		/green_guard failed/,
	);
});

test("a test with no manifest entry is rejected", () => {
	assert.match(
		judge("t", undefined, passed) ?? "",
		/no entry in people-tests.json/,
	);
});

test("the shipped manifest is well formed", () => {
	const manifest = loadPeopleTestManifest();
	assert.ok(Object.keys(manifest).length >= 10, "ten risks plus guards");
	for (const [id, entry] of Object.entries(manifest)) {
		assert.match(entry.slice, /^S[0-6](?: lane [1-4])?$/, `${id}: slice`);
		assert.ok(entry.reason.length > 20, `${id}: reason`);
		assert.ok(entry.file.endsWith(".test.ts"), `${id}: file`);
		if (entry.status === "known_red") {
			assert.ok(entry.failsWith, `${id}: known_red needs failsWith`);
			new RegExp(entry.failsWith, "s");
		}
	}
});

/**
 * The reviewed baseline. Adding a known_red test, or changing a known_red test
 * to green_guard or back, changes these lists and fails the test below until a
 * reviewer edits them here. The JSON alone cannot move a place in or out of
 * the red set.
 */
const KNOWN_RED_BASELINE: string[] = [];
const GREEN_GUARD_BASELINE = [
	"sign-out-removes-this-browsers-push-registration",
	"review-12-saved-explore-views-do-not-survive-sign-out",
	"open-install-live-token-stops-when-a-second-person-joins",
	"review-9-unbound-source-webhook-does-not-choose-configured-owner",
	"webhook-transport-removal-window",
	"P6-silent-collector-alert-goes-to-its-owner",
	"review-13-semantic-query-cache-separates-people",
	"review-8-deployment-requires-admin",
	"review-8-provider-app-settings-require-admin",
	"review-8-uninstall-does-not-disclose-foreign-run",
	"review-8-uninstall-does-not-disclose-source-count",
	"hosted-open-mode-uses-the-only-active-person",
	"hosted-open-mode-refuses-ambiguous-people",
	"with-sign-in-off-only-the-one-active-person-sets-their-name",
	"P3-authorize-picker-offers-only-the-signed-in-persons-connections",
	"console-app-config-requires-admin",
	"console-autostart-requires-admin",
	"console-connector-install-requires-admin",
	"console-reachability-requires-admin",
	"provider-setup-and-invite-issue-person-sessions",
	"provider-sign-in-refuses-every-bad-token-and-attempt",
	"provider-sign-in-matches-issuer-and-subject-never-email",
	"provider-link-needs-a-recent-password",
	"one-invite-redeemed-twice-at-once-has-one-winner",
	"provider-link-exchange-is-cancelled-at-the-attempts-end",
	"provider-link-whose-exchange-ends-after-the-cutoff-links-nothing",
	"provider-link-write-refuses-past-the-cutoff-even-after-a-wait-inside-the-fence",
	"provider-link-write-refuses-when-the-session-ends-first-during-a-slow-write",
	"people-signing-in-together-share-one-fetch-of-the-providers-keys",
	"a-new-test-provider-on-an-earlier-ones-port-is-checked-with-its-own-keys",
	"the-password-page-never-waits-on-the-providers-settings",
	"turning-the-provider-off-names-anyone-left-with-no-way-in-and-refuses-until-resolved",
	"provider-link-deadline-uses-the-server-clock-alone-whatever-the-database-clock-says",
	"a-person-with-no-password-adds-one-once-the-provider-confirms-it-is-them",
	"a-first-password-is-not-written-once-the-providers-proof-has-run-out",
	"a-first-password-is-not-written-when-the-provider-changed-after-the-check",
	"a-first-password-is-not-written-when-the-session-or-person-ended-after-the-check",
	"adding-a-password-writes-nothing-when-the-session-is-signed-out-before-the-provider-returns",
	"adding-a-password-is-refused-when-the-providers-sign-in-is-not-fresh",
	"adding-a-password-is-refused-when-the-provider-confirms-someone-else",
	"an-add-password-request-works-once-and-a-replay-changes-nothing",
	"an-add-password-request-is-short-lived",
	"each-provider-route-acts-only-on-the-person-signed-in",
	"a-new-client-at-the-same-provider-makes-members-link-again-and-keeps-the-admin-in",
	"turning-the-provider-off-and-on-with-a-new-client-makes-members-link-again-but-the-same-client-keeps-links",
	"links-made-before-they-carried-a-client-stay-unproven-at-upgrade-whoever-they-belong-to",
	"an-unproven-link-is-proven-by-the-persons-own-sign-in-under-the-active-client-and-by-nothing-else",
	"an-old-link-from-another-client-is-never-proven-by-a-sign-in-under-the-new-one",
	"an-unproven-link-is-a-persons-way-in-until-it-is-proven-and-saving-the-same-client-keeps-it",
	"settings-says-an-unproven-link-waits-for-the-next-sign-in-through-the-service",
	"a-link-from-an-older-client-is-replaced-when-the-person-links-again-and-never-blocks-anyone",
	"every-place-that-asks-whether-a-link-counts-gives-the-same-answer",
	"a-link-with-no-client-is-its-persons-way-in-and-nobody-else-can-take-its-subject",
	"a-removed-person-is-put-back-only-while-they-still-have-a-way-in",
	"a-person-can-take-the-provider-out-only-while-their-password-works-at-the-sign-in-page",
	"an-admin-who-joined-through-the-provider-and-was-promoted-gets-back-in-from-the-server-by-person-id",
	"with-an-environment-password-the-server-command-resets-another-admin-but-not-the-first",
	"unlinking-rechecks-the-live-session-inside-the-fence",
	"adding-a-password-refuses-what-it-cannot-do-before-asking-the-provider",
	"a-sign-in-name-taken-while-the-provider-is-asked-leaves-no-password-and-provider-sign-in-working",
	"turning-the-provider-off-counts-a-person-the-password-page-cannot-find",
	"a-link-attempt-ends-600-seconds-after-the-password-however-slow-discovery-is",
	"turning-the-provider-off-rechecks-the-admin-and-their-session-inside-the-fence",
	"turning-the-provider-off-needs-the-admins-password-not-just-their-session",
	"a-person-can-unlink-the-provider-only-while-they-keep-a-password",
	"not-you-on-an-approval-signs-out-and-returns-to-the-same-request-as-someone-else",
	"someone-the-provider-knows-but-nobody-invited-is-told-so-plainly",
	"a-browser-back-from-the-service-too-late-gets-the-password-form-and-the-way-back",
	"an-admin-who-only-signs-in-with-the-provider-gets-back-in-from-the-server-while-it-is-down",
	"the-server-reset-command-can-be-run-from-the-pdpp-command-line",
	"password-sign-in-works-while-the-provider-lookup-fails",
	"provider-key-rotation-costs-one-key-fetch-and-an-unknown-key-is-refused",
	"sign-in-page-leads-with-the-provider-and-keeps-the-password-one-step-away",
	"home-reads-answer-for-the-person-signed-in",
	"a-person-who-forgot-her-password-sets-a-new-one-once-the-provider-confirms-it-is-them",
	"a-new-password-without-the-old-one-needs-a-fresh-sign-in-by-the-same-person-within-five-minutes",
	"a-password-changed-while-the-provider-is-asked-is-not-replaced",
	"the-forgot-password-page-puts-the-sign-in-service-way-below-the-device-sentence",
	"the-forgot-password-page-offers-each-way-only-when-it-can-work-for-someone-who-can-sign-in",
	"a-replacement-is-not-written-when-the-proof-runs-out-while-the-write-reads-the-old-password",
	"P12-resource-server-webhooks-belong-to-the-person-who-made-them",
	"review-10-live-token-belongs-to-its-active-maker",
	"P2-consent-approval-is-by-the-person-signed-in",
	"P4-activity-and-audit-reads-show-only-the-signed-in-persons",
	"P8-webhook-list-shows-only-the-signed-in-persons-subscriptions",
	"P9-session-record-reads-are-limited-to-the-signed-in-persons-connections",
	"P11-schedule-list-shows-only-the-signed-in-persons-schedules",
	"P10-collector-queues-and-browser-profiles-do-not-cross-people",
	"P5-changing-my-password-does-not-change-another-persons",
	"P9b-owner-token-record-reads-refuse-another-persons-connection",
	"P7-token-reveal-flow-is-private-to-the-person-who-started-it",
	"P1-console-bearer-belongs-to-the-asking-person",
	"console-connection-config-bearer-belongs-to-caller",
	"console-stream-bearer-belongs-to-caller",
	"console-lexical-search-bearer-belongs-to-caller",
	"console-semantic-search-bearer-belongs-to-caller",
	"console-hybrid-search-bearer-belongs-to-caller",
];

test("the reviewed red baseline holds", () => {
	const manifest = loadPeopleTestManifest();
	const ids = (status: string) =>
		Object.entries(manifest)
			.filter(([, entry]) => entry.status === status)
			.map(([id]) => id)
			.sort();
	assert.deepEqual(ids("known_red"), [...KNOWN_RED_BASELINE].sort());
	assert.deepEqual(ids("green_guard"), [...GREEN_GUARD_BASELINE].sort());
});

test("every manifest entry has its file, its test and its completeness check, and every registered test has an entry", () => {
	const testDir = fileURLToPath(new URL(".", import.meta.url));
	const manifest = loadPeopleTestManifest();
	const files = new Set(Object.values(manifest).map((entry) => entry.file));
	for (const file of files) {
		const source = readFileSync(join(testDir, file), "utf8");
		assert.ok(
			source.includes(`registerCompletenessCheck("${file}")`),
			`${file}: must call registerCompletenessCheck("${file}")`,
		);
	}
	for (const [id, entry] of Object.entries(manifest)) {
		const source = readFileSync(join(testDir, entry.file), "utf8");
		assert.ok(
			new RegExp(`peopleTest\\(\\s*"${id}"`).test(source),
			`${id}: ${entry.file} does not register it`,
		);
	}
	// Every file in the test directory is read, whatever any runner config
	// includes or excludes, so a test file cannot hide from this check.
	for (const name of readdirSync(testDir)) {
		if (!name.endsWith(".test.ts")) continue;
		const source = readFileSync(join(testDir, name), "utf8");
		for (const match of source.matchAll(/peopleTest\(\s*"([^"]+)"/g)) {
			const id = match[1] as string;
			assert.ok(manifest[id], `${name}: ${id} has no entry in people-tests.json`);
			assert.equal(manifest[id]?.file, name, `${id}: registered in ${name}`);
		}
	}
});
