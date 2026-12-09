// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { closeDb, initDb } from "../server/db.ts";
import { systemScope } from "../server/person-scope.ts";
import {
	describePairwiseIssuerMismatch,
	PairwiseAsIdentityContextSlot,
	resolvePairwiseDeploymentIssuer,
	startPairwiseAfterListen,
} from "../server/pairwise-as-context.ts";
import { getPairwiseV1Handle } from "../server/pairwise-identity.ts";

const EPHEMERAL = "http://localhost:41234";
const CONFIGURED = "https://as.example";

async function boot(sources: {
	configuredIssuer?: string;
	configuredPublicUrl?: string;
	ephemeralIssuer: string;
	onIssuerMismatch?: (mismatch: { configured: string; recorded: string }) => void;
}) {
	const slot = new PairwiseAsIdentityContextSlot();
	const issuer = await startPairwiseAfterListen({
		system: systemScope("pairwise boot test"),
		backfill: async () => undefined,
		context: slot,
		resolveIssuer: () => resolvePairwiseDeploymentIssuer(sources),
	});
	const appId = await getPairwiseV1Handle({
		clientId: "@owner",
		clientSector: slot.resolveClientSector("@owner"),
		internalId: "cin_a",
		issuer: slot.issuer,
		kind: "instance",
		sourceId: "https://source.example/a",
		subjectId: "owner-a",
	});
	return { appId, issuer };
}

test("an app keeps its person id when a server first recorded an ephemeral issuer and is later given a configured one", async () => {
	initDb(":memory:");
	try {
		const first = await boot({ ephemeralIssuer: EPHEMERAL });
		assert.equal(first.issuer, EPHEMERAL);

		const second = await boot({ configuredIssuer: CONFIGURED, ephemeralIssuer: "http://localhost:50999" });
		assert.equal(second.issuer, EPHEMERAL, "the recorded issuer wins until an explicit migration changes it");
		assert.equal(second.appId, first.appId, "the same app sees the same id after the restart");
	} finally {
		closeDb();
	}
});

test("a first boot with a configured issuer records and uses it", async () => {
	initDb(":memory:");
	try {
		const first = await boot({ configuredIssuer: CONFIGURED, ephemeralIssuer: EPHEMERAL });
		assert.equal(first.issuer, CONFIGURED);
		const second = await boot({ ephemeralIssuer: "http://localhost:50999" });
		assert.equal(second.issuer, CONFIGURED);
		assert.equal(second.appId, first.appId);
	} finally {
		closeDb();
	}
});

test("a first boot that was named by the configured public URL reports a different public URL on a later boot", async () => {
	initDb(":memory:");
	try {
		await boot({ configuredPublicUrl: CONFIGURED, ephemeralIssuer: EPHEMERAL });
		const { onIssuerMismatch, seen } = mismatches();
		const second = await boot({
			configuredPublicUrl: "https://moved.example",
			ephemeralIssuer: "http://localhost:50999",
			onIssuerMismatch,
		});
		assert.equal(second.issuer, CONFIGURED, "the recorded issuer wins");
		assert.deepEqual(seen, [{ configured: "https://moved.example", recorded: CONFIGURED }]);
		const same = mismatches();
		await boot({ configuredPublicUrl: CONFIGURED, ephemeralIssuer: EPHEMERAL, onIssuerMismatch: same.onIssuerMismatch });
		assert.deepEqual(same.seen, [], "the same public URL is not drift");
		const issuerWins = mismatches();
		await boot({
			configuredIssuer: CONFIGURED,
			configuredPublicUrl: "https://moved.example",
			ephemeralIssuer: EPHEMERAL,
			onIssuerMismatch: issuerWins.onIssuerMismatch,
		});
		assert.deepEqual(issuerWins.seen, [], "a configured issuer is the candidate when both are set, so the public URL is not compared");
	} finally {
		closeDb();
	}
});

const mismatches = (): { seen: Array<{ configured: string; recorded: string }>; onIssuerMismatch: (m: { configured: string; recorded: string }) => void } => {
	const seen: Array<{ configured: string; recorded: string }> = [];
	return { onIssuerMismatch: (m) => void seen.push(m), seen };
};

test("a configured issuer that differs from the recorded one is reported once, with both issuers", async () => {
	initDb(":memory:");
	try {
		await boot({ ephemeralIssuer: EPHEMERAL });
		const { onIssuerMismatch, seen } = mismatches();
		const second = await boot({ configuredIssuer: CONFIGURED, ephemeralIssuer: "http://localhost:50999", onIssuerMismatch });
		assert.equal(second.issuer, EPHEMERAL, "the recorded issuer still wins");
		assert.deepEqual(seen, [{ configured: CONFIGURED, recorded: EPHEMERAL }]);
	} finally {
		closeDb();
	}
});

test("no mismatch is reported when the configured issuer is the recorded one, when none is configured, or on a first boot", async () => {
	initDb(":memory:");
	try {
		const first = mismatches();
		await boot({ configuredIssuer: CONFIGURED, ephemeralIssuer: EPHEMERAL, onIssuerMismatch: first.onIssuerMismatch });
		const same = mismatches();
		await boot({ configuredIssuer: CONFIGURED, ephemeralIssuer: EPHEMERAL, onIssuerMismatch: same.onIssuerMismatch });
		const none = mismatches();
		await boot({ ephemeralIssuer: "http://localhost:50999", onIssuerMismatch: none.onIssuerMismatch });
		assert.deepEqual([first.seen, same.seen, none.seen], [[], [], []]);
	} finally {
		closeDb();
	}
});

test("the operator message names both issuers, the effect on ids, and says no migration command exists yet", () => {
	const message = describePairwiseIssuerMismatch({ configured: CONFIGURED, recorded: EPHEMERAL });
	assert.match(message, new RegExp(EPHEMERAL, "u"));
	assert.match(message, new RegExp(CONFIGURED, "u"));
	assert.match(message, /keeping the recorded issuer/iu);
	assert.match(message, /no operator command/iu);
});

test("a notifier that throws on an issuer mismatch does not fail the boot, and the recorded issuer is still used", async () => {
	initDb(":memory:");
	try {
		await boot({ ephemeralIssuer: EPHEMERAL });
		const second = await boot({
			configuredIssuer: CONFIGURED,
			ephemeralIssuer: "http://localhost:50999",
			onIssuerMismatch: () => {
				throw new Error("the log sink is broken");
			},
		});
		assert.equal(second.issuer, EPHEMERAL, "the recorded issuer still wins");
	} finally {
		closeDb();
	}
});
