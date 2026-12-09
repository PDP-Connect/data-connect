// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Proves that markConnectorSummaryEvidenceDirtyForPerson scopes its UPDATE
 * to the requesting person's connections only. Person B cannot dirty person A's
 * evidence row by passing A's connector_instance_id.
 *
 * Falsifiability: removing the connection filter from createConnectorSummaryStore.markDirty
 * causes the "B cannot dirty A" assertion to fail.
 */

import assert from "node:assert/strict";
import { getDb } from "../server/db.ts";
import {
	markConnectorSummaryEvidenceDirtyForPerson,
} from "../server/connector-summary-read-model.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const NOW = "2040-01-01T00:00:00.000Z";
const CONNECTOR_ID = "c_two_person_test";
const PERSON_A = "subject_person_a";
const PERSON_B = "subject_person_b";
const CONN_A = "cin_person_a_001";
const CONN_B = "cin_person_b_001";

function scopeA() {
	return personScopeFromCheckedSubject(PERSON_A, "owner_session");
}

function scopeB() {
	return personScopeFromCheckedSubject(PERSON_B, "owner_session");
}

async function seedFixture(): Promise<void> {
	if (isPostgresStorageBackend()) {
		await postgresQuery(
			`INSERT INTO connectors(connector_id, manifest, created_at) VALUES ($1, '{}', $2)
       ON CONFLICT DO NOTHING`,
			[CONNECTOR_ID, NOW],
		);
		for (const [connId, subject] of [
			[CONN_A, PERSON_A],
			[CONN_B, PERSON_B],
		] as const) {
			await postgresQuery(
				`INSERT INTO connector_instances(
           connector_instance_id, owner_subject_id, connector_id,
           display_name, status, source_kind, source_binding_key,
           source_binding_json, created_at, updated_at, revoked_at
         ) VALUES ($1, $2, $3, 'x', 'active', 'account', $1, '{}', $4, $4, NULL)
         ON CONFLICT DO NOTHING`,
				[connId, subject, CONNECTOR_ID, NOW],
			);
			await postgresQuery(
				`INSERT INTO connector_summary_evidence(
           connector_instance_id, dirty, state, last_error,
           canonical_evidence_revision, list_summary_projection_reason_code,
           source_event_seq
         ) VALUES ($1, 0, 'clean', NULL, 0, 'initial', NULL)
         ON CONFLICT DO NOTHING`,
				[connId],
			);
		}
	} else {
		const db = getDb();
		db.prepare(
			`INSERT OR IGNORE INTO connectors(connector_id, manifest, created_at)
       VALUES (?, '{}', ?)`,
		).run(CONNECTOR_ID, NOW);
		for (const [connId, subject] of [
			[CONN_A, PERSON_A],
			[CONN_B, PERSON_B],
		] as const) {
			db.prepare(
				`INSERT OR IGNORE INTO connector_instances(
           connector_instance_id, owner_subject_id, connector_id,
           display_name, status, source_kind, source_binding_key,
           source_binding_json, created_at, updated_at, revoked_at
         ) VALUES (?, ?, ?, 'x', 'active', 'account', ?, '{}', ?, ?, NULL)`,
			).run(connId, subject, CONNECTOR_ID, connId, NOW, NOW);
			db.prepare(
				`INSERT OR IGNORE INTO connector_summary_evidence(
           connector_instance_id, dirty, state, last_error,
           canonical_evidence_revision, list_summary_projection_reason_code,
           source_event_seq
         ) VALUES (?, 0, 'clean', NULL, 0, 'initial', NULL)`,
			).run(connId);
		}
	}
}

async function readDirty(connId: string): Promise<number> {
	if (isPostgresStorageBackend()) {
		const result = await postgresQuery<{ dirty: number }>(
			`SELECT dirty FROM connector_summary_evidence WHERE connector_instance_id = $1`,
			[connId],
		);
		return result.rows[0]?.dirty ?? -1;
	}
	const row = getDb()
		.prepare(
			`SELECT dirty FROM connector_summary_evidence WHERE connector_instance_id = ?`,
		)
		.get<{ dirty: number }>(connId);
	return row?.dirty ?? -1;
}

eachBackend(
	"person B scope cannot dirty person A's evidence row using A's connector_instance_id",
	async () => {
		await seedFixture();

		assert.equal(await readDirty(CONN_A), 0, "A starts clean");
		assert.equal(await readDirty(CONN_B), 0, "B starts clean");

		// B attempts to dirty A's row by passing A's connection id — must be a no-op.
		await markConnectorSummaryEvidenceDirtyForPerson(scopeB(), {
			connectorInstanceId: CONN_A,
			reason: "run.completed",
		});

		assert.equal(await readDirty(CONN_A), 0, "A's row must NOT be dirtied by B's scope");
		assert.equal(await readDirty(CONN_B), 0, "B's row is unaffected");

		// Confirm the scope DOES work for B's own row.
		await markConnectorSummaryEvidenceDirtyForPerson(scopeB(), {
			connectorInstanceId: CONN_B,
			reason: "run.completed",
		});
		assert.equal(await readDirty(CONN_B), 1, "B can dirty B's own row");
		assert.equal(await readDirty(CONN_A), 0, "A still clean after B dirties B's own");

		// Confirm the scope works for A's own row.
		await markConnectorSummaryEvidenceDirtyForPerson(scopeA(), {
			connectorInstanceId: CONN_A,
			reason: "run.completed",
		});
		assert.equal(await readDirty(CONN_A), 1, "A can dirty A's own row");
	},
);
