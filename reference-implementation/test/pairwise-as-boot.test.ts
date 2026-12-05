// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { closeDb, initDb } from "../server/db.ts";
import {
	PairwiseAsIdentityContextSlot,
	resolvePairwiseDeploymentIssuer,
	startPairwiseAfterListen,
} from "../server/pairwise-as-context.ts";
import { getPairwiseV1Handle } from "../server/pairwise-identity.ts";

const EPHEMERAL = "http://localhost:41234";
const CONFIGURED = "https://as.example";

async function boot(sources: { configuredIssuer?: string; ephemeralIssuer: string }) {
	const slot = new PairwiseAsIdentityContextSlot();
	const issuer = await startPairwiseAfterListen({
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
