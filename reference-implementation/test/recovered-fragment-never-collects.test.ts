// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A recovered fragment (server/recovered-fragment.ts) keeps records from a data source that was removed and never
 * collects again. Risk: some path makes it active or starts a run for it. Every path that starts a run admits only an
 * active connection (`admitOwnerRunConnection`), so the rule is that no write can make a fragment active: the
 * connection store's `updateStatus` and `upsert` refuse it, on both stores. Then each owner path that tries is
 * refused and leaves it as it was: resume (session and script token), reactivate (session and script token), and
 * Sync now. The before-invite claim test (people-claim-unowned.test.ts) covers Sync now and resume on the fragment the
 * claim writes; the capture route's refusal is in static-secret-credential-probe-route.test.ts. Oracle: the status
 * and binding, and the run history, before and after.
 */

import assert from "node:assert/strict"
import { after, before, describe, test } from "node:test"

import { closeDb, getDb, initDb } from "../server/db.ts"
import { closePostgresStorage, initPostgresStorage, isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts"
import { createPostgresConnectorInstanceStore, createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts"
import { isRecoveredFragmentBinding } from "../server/recovered-fragment.ts"
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts"
import { OWNER_PASSWORD, type SoloOwnerWorld, signInAs, startPeopleWorld } from "./helpers/people/world.ts"
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts"
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts"

const FRAGMENT_BINDING = { kind: "historical_archive", recovery_reason: "connection_metadata_missing" }

function refused(err: unknown): boolean {
	return (err as { code?: string } | null)?.code === "connector_instance_archived"
}

test("the SQLite store refuses to make a fragment active, by status or by upsert; pausing and removing it stay allowed", async () => {
	initDb(":memory:")
	try {
		getDb().prepare("INSERT INTO connectors (connector_id, manifest, created_at) VALUES ('c', '{}', '2026-01-01')").run()
		const store = createSqliteConnectorInstanceStore()
		const fragment = {
			connectorId: "c",
			connectorInstanceId: "cin_fragment",
			createdAt: "2026-01-01",
			displayName: "c",
			ownerSubjectId: "owner_local",
			sourceBinding: FRAGMENT_BINDING,
			sourceBindingKey: "removed:cin_fragment",
			sourceKind: "account",
			status: "paused",
			updatedAt: "2026-01-01",
		}
		await store.upsert(fragment)
		assert.throws(() => store.updateStatus("cin_fragment", { status: "active", updatedAt: "2026-01-02" }), refused, "resume")
		assert.throws(() => store.updateStatus("cin_fragment", { status: "draft", updatedAt: "2026-01-02" }), refused, "draft")
		assert.throws(() => store.upsert({ ...fragment, status: "active" }), refused, "an upsert that meets it by binding")
		assert.throws(
			() => store.upsert({ ...fragment, sourceBinding: { kind: "account" }, sourceBindingKey: "other", status: "active" }),
			refused,
			"an upsert that meets it by id"
		)
		assert.equal(store.get("cin_fragment")?.status, "paused")
		store.updateStatus("cin_fragment", { status: "revoked", updatedAt: "2026-01-03" })
		assert.equal(store.get("cin_fragment")?.status, "revoked", "removing it is allowed")
		assert.throws(
			() => store.updateStatus("cin_fragment", { revokedAt: null, status: "active", updatedAt: "2026-01-04" }),
			refused,
			"reactivate"
		)
		assert.ok(isRecoveredFragmentBinding(store.get("cin_fragment")?.sourceBinding), "it is still a fragment (removing it records why)")
		// Control: a historical archive that is not a bare fragment (a transferred source) can be made active.
		await store.upsert({
			...fragment,
			connectorInstanceId: "cin_transferred",
			sourceBinding: { ...FRAGMENT_BINDING, recovery_reason: "uat_record_transfer" },
			sourceBindingKey: "transferred",
		})
		store.updateStatus("cin_transferred", { status: "active", updatedAt: "2026-01-02" })
		assert.equal(store.get("cin_transferred")?.status, "active")
	} finally {
		closeDb()
	}
})

test(
	"the PostgreSQL store refuses to make a fragment active, by status or by upsert",
	{
		skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL is unset",
	},
	async () => {
		assert.ok(configuredPostgresTestUrl)
		await withTemporaryPostgresDatabase(
			{
				closeConnections: closePostgresStorage,
				connectionString: configuredPostgresTestUrl,
				databaseName: "recovered_fragment_never_collects",
			},
			async databaseUrl => {
				await initPostgresStorage({ backend: "postgres", databaseUrl })
				await postgresQuery("INSERT INTO connectors (connector_id, manifest, created_at) VALUES ('c', '{}'::jsonb, '2026-01-01')")
				const store = createPostgresConnectorInstanceStore()
				const fragment = {
					connectorId: "c",
					connectorInstanceId: "cin_fragment",
					createdAt: "2026-01-01",
					displayName: "c",
					ownerSubjectId: "owner_local",
					sourceBinding: FRAGMENT_BINDING,
					sourceBindingKey: "removed:cin_fragment",
					sourceKind: "account",
					status: "paused",
					updatedAt: "2026-01-01",
				}
				await store.upsert(fragment)
				await assert.rejects(store.updateStatus("cin_fragment", { status: "active", updatedAt: "2026-01-02" }), refused, "resume")
				await assert.rejects(store.upsert({ ...fragment, status: "active" }), refused, "an upsert that meets it by binding")
				await assert.rejects(
					store.upsert({ ...fragment, sourceBinding: { kind: "account" }, sourceBindingKey: "other", status: "active" }),
					refused,
					"an upsert that meets it by id"
				)
				await store.updateStatus("cin_fragment", { status: "revoked", updatedAt: "2026-01-03" })
				await assert.rejects(
					store.updateStatus("cin_fragment", { revokedAt: null, status: "active", updatedAt: "2026-01-04" }),
					refused,
					"reactivate"
				)
				const after = await store.get("cin_fragment")
				assert.equal(after?.status, "revoked")
				assert.ok(isRecoveredFragmentBinding(after?.sourceBinding), "it is still a fragment (removing it records why)")
			}
		)
	}
)

let solo: SoloOwnerWorld
let cookie: string

async function rows<T extends Record<string, unknown>>(sql: string): Promise<T[]> {
	if (isPostgresStorageBackend()) return (await postgresQuery<T>(sql)).rows
	return getDb().prepare(sql).all() as T[]
}

async function state(id: string) {
	const instance = await createRequestConnectorInstanceStore().get(id)
	const runs = await rows<{ n: number | string }>(`SELECT COUNT(*) AS n FROM run_history WHERE connector_instance_id = '${id}'`)
	return { binding: instance?.sourceBinding, runs: Number(runs[0]?.n ?? 0), status: instance?.status }
}

describe("a server with a fragment", () => {
	before(async () => {
		solo = await startPeopleWorld({ appManagedPassword: true, soloOwner: true })
		cookie = await signInAs(solo.asUrl, "", OWNER_PASSWORD)
	})

	after(async () => {
		await solo.close()
	})

	test("every owner path that would make a fragment collect is refused and leaves it as it was", async () => {
		const A = solo.people.A
		const id = "cin_world_fragment"
		await createRequestConnectorInstanceStore().upsert({
			connectorId: A.connectorId,
			connectorInstanceId: id,
			createdAt: "2026-01-01T00:00:00Z",
			displayName: A.connectorId,
			ownerSubjectId: A.subject,
			sourceBinding: FRAGMENT_BINDING,
			sourceBindingKey: `removed:${id}`,
			sourceKind: "account",
			status: "paused",
			updatedAt: "2026-01-01T00:00:00Z",
		})
		const paused = await state(id)
		assert.deepEqual(paused, { binding: FRAGMENT_BINDING, runs: 0, status: "paused" })

		const session = (path: string) =>
			fetch(`${solo.asUrl}${path}`, { body: "{}", headers: { "Content-Type": "application/json", Cookie: cookie }, method: "POST" })
		const token = (path: string) =>
			fetch(`${solo.rsUrl}${path}`, {
				body: "{}",
				headers: { Authorization: `Bearer ${A.ownerToken}`, "Content-Type": "application/json" },
				method: "POST",
			})

		const attempts: [string, () => Promise<Response>][] = [
			["session resume", () => session(`/_ref/connections/${id}/resume`)],
			["script token resume", () => token(`/v1/owner/connections/${id}/resume`)],
			["Sync now", () => session(`/_ref/connections/${id}/run`)],
		]
		for (const [name, attempt] of attempts) {
			const response = await attempt()
			assert.ok(response.status >= 400 && response.status < 500, `${name} is refused (${response.status}: ${await response.text()})`)
			assert.deepEqual(await state(id), paused, `${name} leaves it as it was`)
		}

		await createRequestConnectorInstanceStore().updateStatus(id, { status: "revoked", updatedAt: "2026-01-02T00:00:00Z" })
		const removed = await state(id)
		for (const [name, attempt] of [
			["session reactivate", () => session(`/_ref/connections/${id}/reactivate`)],
			["script token reactivate", () => token(`/v1/owner/connections/${id}/reactivate`)],
		] as [string, () => Promise<Response>][]) {
			const response = await attempt()
			assert.equal(response.status, 409, `${name} is refused (${await response.text()})`)
			assert.deepEqual(await state(id), removed, `${name} leaves it as it was`)
		}
	})
})
