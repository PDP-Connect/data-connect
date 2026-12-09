// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock } from "node:test";
import { getDb } from "../server/db.ts";
import { createOwnerPasswordVerifier } from "../server/owner-password-verifier.ts";
import { getPostgresPool, isPostgresStorageBackend } from "../server/postgres-storage.ts";
import { createPeopleInvite, createPeopleStore, redeemPeopleInvite, sqlAll } from "../server/stores/people-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

type Redemption = ReturnType<typeof redeemPeopleInvite>;

async function redeemAfterSqliteWait(expiresAt: number, redeem: () => Redemption): Promise<Awaited<Redemption>> {
	const db = getDb();
	const transaction = db.transaction.bind(db);
	const delay = mock.method(db, "transaction", <T>(body: () => T) => {
		const write = transaction(body);
		const runImmediate = write.immediate;
		return Object.assign(() => write(), {
			immediate: () => {
				// SQLite's writer acquisition is synchronous. Delay entry at
				// that boundary, then run the real immediate transaction.
				const remainingMs = expiresAt * 1000 - Date.now();
				assert.ok(remainingMs > 0, "redemption must start before expiration");
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, remainingMs);
				assert.ok(Date.now() >= expiresAt * 1000);
				return runImmediate();
			},
		});
	});
	try {
		// Awaited inside, so the delay covers the redemption's transaction wherever it opens it (it may await first).
		return await redeem();
	} finally {
		delay.mock.restore();
	}
}

async function redeemAfterPostgresRowLock(id: string, expiresAt: number, redeem: () => Redemption) {
	const pool = getPostgresPool();
	const holder = await pool.connect();
	let claiming: Redemption | undefined;
	try {
		await holder.query("BEGIN");
		const { rows: [{ pid } = { pid: 0 }] } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
		await holder.query("SELECT invite_id FROM people_invites WHERE invite_id = $1 FOR UPDATE", [id]);
		assert.ok(Date.now() < expiresAt * 1000, "redemption must start before expiration");
		claiming = redeem();
		const deadline = performance.now() + 5_000;
		while (true) {
			const { rows: [row] } = await pool.query<{ waiting: boolean }>(
				"SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))) AS waiting",
				[pid],
			);
			if (row?.waiting) break;
			assert.ok(performance.now() < deadline, "redemption must wait on the invite row");
		}
		await holder.query("SELECT pg_sleep(GREATEST(0, $1 - EXTRACT(EPOCH FROM clock_timestamp())))", [expiresAt]);
	} finally {
		await holder.query("ROLLBACK").finally(() => holder.release());
	}
	return await claiming;
}

eachBackend("an invite that expires while redemption waits cannot be claimed", async () => {
	const people = createPeopleStore();
	await people.adoptInstallOwner("invite-expiry-admin");
	await sqlAll("UPDATE people_install_state SET inviting_allowed_at = 1 RETURNING singleton");
	const invite = await createPeopleInvite("invite-expiry-admin", "Invited person");
	assert.ok(invite);
	const verifier = await createOwnerPasswordVerifier("synthetic invite expiry password");
	const expiresAt = Math.floor(Date.now() / 1000) + 2;
	await sqlAll("UPDATE people_invites SET expires_at = ? WHERE invite_id = ? RETURNING invite_id", [expiresAt, invite.id]);
	const redeem = () => redeemPeopleInvite({
		name: "Invited person",
		recoveryCodeHash: "synthetic-recovery-hash",
		signInName: "invited-person",
		token: invite.token,
		verifier,
	});
	const result = await (isPostgresStorageBackend()
		? redeemAfterPostgresRowLock(invite.id, expiresAt, redeem)
		: redeemAfterSqliteWait(expiresAt, redeem));
	assert.deepEqual(result, { kind: "invalid" });
	assert.equal(await people.findBySignInName("invited-person"), null);
	assert.deepEqual(await sqlAll("SELECT invite_id FROM people_invites WHERE invite_id = ?", [invite.id]), [
		{ invite_id: invite.id },
	]);
});
