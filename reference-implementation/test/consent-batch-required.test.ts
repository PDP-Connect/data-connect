// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { getDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";

type Manifest = { connector_id: string; streams: { name: string }[] };
const load = (name: string): Manifest =>
	JSON.parse(
		readFileSync(
			new URL(`../fixtures/seed-manifests/${name}.json`, import.meta.url),
			"utf8",
		),
	) as Manifest;

test("batch review locks a required stream and refuses a missing required selection", async () => {
	const server = await startServer({
		asPort: 0,
		dbPath: ":memory:",
		preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
		quiet: true,
		rsPort: 0,
	});
	const as = `http://localhost:${server.asPort}`;
	const first = load("spotify");
	const second = load("reddit");
	const required = "top_artists";
	const optional = first.streams.find(({ name }) => name !== required)?.name;
	assert.ok(optional);
	try {
		for (const manifest of [first, second]) {
			const response = await fetch(`${as}/connectors`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(manifest),
			});
			assert.ok(response.status < 400);
			const connectorId = new URL(manifest.connector_id).pathname
				.split("/")
				.filter(Boolean)
				.at(-1);
			assert.ok(connectorId);
			const now = new Date().toISOString();
			await createSqliteConnectorInstanceStore().upsert({
				connectorId,
				connectorInstanceId: `cin_batch_${connectorId}`,
				createdAt: now,
				displayName: "Batch fixture",
				ownerSubjectId: "owner_local",
				sourceBinding: { fixture: connectorId },
				sourceBindingKey: `batch:${connectorId}`,
				sourceKind: "manual",
				status: "active",
				updatedAt: now,
			});
		}
		const details = (manifest: Manifest, streams: unknown[]) => ({
			type: "https://pdpp.dev/data-access",
			source: { id: manifest.connector_id, kind: "connector" },
			access_mode: "continuous",
			purpose_code: "https://pdpp.dev/purpose/personalization",
			streams,
		});
		const start = await fetch(`${as}/oauth/par`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				client_id: "longview",
				client_display: { name: "Fixture client" },
				authorization_details: [
					details(first, [
						{ name: required, fields: ["*"], necessity: "required" },
						{ name: optional, fields: ["*"], necessity: "optional" },
					]),
					details(second, [
						{ name: "posts", fields: ["*"], necessity: "optional" },
					]),
				],
			}),
		});
		assert.ok(start.status === 200 || start.status === 201);
		const { request_uri } = (await start.json()) as { request_uri: string };
		assert.ok(request_uri);
		const page = await fetch(
			`${as}/consent?request_uri=${encodeURIComponent(request_uri)}`,
		);
		assert.equal(page.status, 200);
		const html = await page.text();
		const inputs = [...html.matchAll(/<input\b[^>]*>/g)].map(([tag]) => tag);
		const named = (value: string) =>
			inputs.filter(
				(tag) =>
					tag.includes('name="narrow_streams_0"') &&
					tag.includes(`value="${value}"`),
			);
		assert.ok(
			named(required).some(
				(tag) =>
					tag.includes('type="checkbox"') && tag.includes("checked disabled"),
			),
		);
		assert.ok(
			named(required).some(
				(tag) =>
					tag.includes('type="hidden"') &&
					tag.includes('form="hosted-ui-batch-per-source-form"'),
			),
		);
		assert.ok(
			named(optional).some(
				(tag) => tag.includes('type="checkbox"') && !tag.includes("disabled"),
			),
		);
		assert.ok(!named(optional).some((tag) => tag.includes('type="hidden"')));

		const form = new URLSearchParams({
			request_uri,
			subject_id: "owner_local",
			narrow_choice_0: "1",
			narrow_streams_0: optional,
			narrow_streams_1: "posts",
			confirm_reviewed_decision: "1",
		});
		form.append("approved_source_indexes", "0");
		form.append("approved_source_indexes", "1");
		const refused = await fetch(`${as}/consent/review`, {
			method: "POST",
			body: form.toString(),
			headers: {
				Accept: "application/json",
				"Content-Type": "application/x-www-form-urlencoded",
			},
		});
		assert.ok(refused.status >= 400 && refused.status < 500);
		assert.equal(
			(
				getDb().prepare("SELECT COUNT(*) AS n FROM grants").get() as {
					n: number;
				}
			).n,
			0,
		);
	} finally {
		await closeTestServer(server);
	}
});
