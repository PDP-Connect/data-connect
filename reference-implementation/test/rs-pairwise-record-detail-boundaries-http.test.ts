// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import {
	assertNoInternalIds,
	CLIENT_A,
	CLIENT_B,
	CLIENT_TOKEN,
	CONNECTOR_ID,
	type Fixture,
	INTERNAL_A,
	INTERNAL_B,
	INTERNAL_C,
	INTERNAL_FOREIGN,
	ingestRecord,
	makeFixture,
	OWNER_A,
	OWNER_B,
	OWNER_C,
	OWNER_SUBJECT,
	OWNER_TOKEN,
	SOURCE_ID,
} from "./helpers/pairwise-rs-read-fixture.ts";

function tokenBindings(
	fx: Fixture,
	token: string,
): Array<Record<string, unknown>> {
	const info = fx.introspection.get(token);
	assert.ok(info);
	assert.ok(Array.isArray(info.pdpp_instance_bindings));
	return info.pdpp_instance_bindings as Array<Record<string, unknown>>;
}

test("foreign handles and stored ids outside the caller's scope never resolve, and say nothing about the id", async (t) => {
	const fx = await makeFixture(t);
	const outside = [INTERNAL_C, INTERNAL_FOREIGN, "cin_never_existed"];
	const requests = [
		["client foreign handle", () => fx.client("/v1/streams/top_artists/records/shared?instance_id=inst_foreign_handle")],
		["owner foreign handle", () => fx.owner(`/v1/streams/top_artists/records/shared?connector_id=${CONNECTOR_ID}&instance_id=inst_foreign_handle`)],
		...outside.flatMap((id) =>
			["instance_id", "connection_id"].flatMap((name) => [
				[`client ${name}=${id}`, () => fx.client(`/v1/streams/top_artists/records/shared?${name}=${id}`)] as const,
				[`owner ${name}=${id}`, () => fx.owner(`/v1/streams/top_artists/records/shared?connector_id=${CONNECTOR_ID}&${name}=${id}`)] as const,
			]),
		),
	] as const;
	const failures: string[] = [];
	let reference: string | null = null;
	for (const [label, send] of requests) {
		const reply = await send();
		if (reply.status !== 404) failures.push(`${label}: expected 404, got ${reply.status}`);
		for (const id of [INTERNAL_A, INTERNAL_B, INTERNAL_C, INTERNAL_FOREIGN]) {
			if (reply.text.includes(id)) failures.push(`${label}: leaked ${id}`);
		}
		// An existing id outside the scope is answered exactly as an id that never existed.
		const error = JSON.stringify((reply.body.error as Record<string, unknown>)?.message);
		if (label.includes("client") && label.includes("connection_id")) {
			reference ??= error;
			if (error !== reference) failures.push(`${label}: its message differs from an unknown id's`);
		}
	}
	assert.deepEqual(failures, []);
});

test("a saved direct link that names a stored id the caller's scope holds opens the record, answered with public ids", async (t) => {
	const fx = await makeFixture(t);
	const failures: string[] = [];
	for (const name of ["connection_id", "instance_id"]) {
		const client = await fx.client(`/v1/streams/top_artists/records/shared?${name}=${INTERNAL_A}`);
		const owner = await fx.owner(
			`/v1/streams/top_artists/records/shared?connector_id=${CONNECTOR_ID}&${name}=${INTERNAL_A}`,
		);
		for (const [who, reply, handle] of [["client", client, CLIENT_A], ["owner", owner, OWNER_A]] as const) {
			if (reply.status !== 200) failures.push(`${who} ${name}: expected 200, got ${reply.status}`);
			if (reply.body.instance_id !== handle) failures.push(`${who} ${name}: wrong public handle`);
			if (reply.text.includes(INTERNAL_A) || reply.text.includes(INTERNAL_B)) failures.push(`${who} ${name}: leaked a stored id`);
		}
	}
	assert.deepEqual(failures, []);
});

test("owner detail accepts equal canonical and deprecated public selectors", async (t) => {
	const fx = await makeFixture(t);
	const reply = await fx.owner(
		`/v1/streams/top_artists/records/shared?connector_id=${CONNECTOR_ID}&instance_id=${OWNER_A}&connection_id=${OWNER_A}`,
	);
	assert.equal(reply.status, 200, reply.text);
	assert.equal(reply.body.instance_id, OWNER_A);
	assert.equal(
		(reply.body.data as Record<string, unknown>)?.name,
		"application A",
	);
	assertNoInternalIds(reply.text);
});

test("an invalid owner source binding for an unselected instance does not block the selected one", async (t) => {
	const fx = await makeFixture(t);
	const bindings = tokenBindings(fx, OWNER_TOKEN);
	assert.ok(bindings[1]);
	bindings[1].source_id = "https://sources.example/records/foreign-source";
	const reply = await fx.owner(
		`/v1/streams/top_artists/records/shared?connector_id=${CONNECTOR_ID}&instance_id=${OWNER_A}`,
	);
	assert.equal(reply.status, 200, reply.text);
	assert.equal(reply.body.instance_id, OWNER_A);
	assertNoInternalIds(reply.text);
});

test("an unselected owner binding owned by another subject does not block the selected one, and is refused when selected", async (t) => {
	const fx = await makeFixture(t);
	const foreignInstance = "cin_pairwise_detail_other_subject";
	const now = new Date().toISOString();
	await fx.store.upsert({
		connectorId: CONNECTOR_ID,
		connectorInstanceId: foreignInstance,
		createdAt: now,
		displayName: "foreign owner instance",
		ownerSubjectId: "different_owner_subject",
		sourceBinding: { fixture: foreignInstance },
		sourceBindingKey: foreignInstance,
		sourceKind: "account",
		status: "active",
		updatedAt: now,
	});
	const bindings = tokenBindings(fx, OWNER_TOKEN);
	assert.ok(bindings[1]);
	bindings[1].rs_instance = foreignInstance;
	const selected = await fx.owner(
		`/v1/streams/top_artists/records/shared?connector_id=${CONNECTOR_ID}&instance_id=${OWNER_A}`,
	);
	assert.equal(selected.status, 200, selected.text);
	assert.equal(selected.body.instance_id, OWNER_A);
	const foreign = await fx.owner(
		`/v1/streams/top_artists/records/shared?connector_id=${CONNECTOR_ID}&instance_id=${OWNER_B}`,
	);
	assert.equal(foreign.status, 403, foreign.text);
	assert.equal(
		(foreign.body.error as Record<string, unknown>)?.code,
		"grant_invalid",
	);
	assert.ok(!foreign.text.includes(foreignInstance));
	assertNoInternalIds(foreign.text);
});

test("an unselected client binding owned by another subject fails before selection", async (t) => {
	const fx = await makeFixture(t);
	const foreignInstance = "cin_pairwise_detail_other_client_subject";
	const now = new Date().toISOString();
	await fx.store.upsert({
		connectorId: CONNECTOR_ID,
		connectorInstanceId: foreignInstance,
		createdAt: now,
		displayName: "foreign client binding",
		ownerSubjectId: "different_owner_subject",
		sourceBinding: { fixture: foreignInstance },
		sourceBindingKey: foreignInstance,
		sourceKind: "account",
		status: "active",
		updatedAt: now,
	});
	for (const binding of tokenBindings(fx, CLIENT_TOKEN)) {
		if (binding.instance_id === CLIENT_B) binding.rs_instance = foreignInstance;
	}
	const reply = await fx.client(
		`/v1/streams/top_artists/records/shared?instance_id=${CLIENT_A}`,
	);
	assert.equal(reply.status, 403, reply.text);
	assert.equal(
		(reply.body.error as Record<string, unknown>)?.code,
		"grant_invalid",
	);
	assert.ok(!reply.text.includes(foreignInstance));
	assertNoInternalIds(reply.text);
});

test("a stored owner instance without an authenticated binding remains outside the owner scope", async (t) => {
	const fx = await makeFixture(t);
	const unbound = "cin_pairwise_detail_unbound";
	const now = new Date().toISOString();
	await fx.store.upsert({
		connectorId: CONNECTOR_ID,
		connectorInstanceId: unbound,
		createdAt: now,
		displayName: "unbound owner instance",
		ownerSubjectId: OWNER_SUBJECT,
		sourceBinding: { fixture: unbound },
		sourceBindingKey: unbound,
		sourceKind: "account",
		status: "active",
		updatedAt: now,
	});
	await ingestRecord(
		{ connector_id: CONNECTOR_ID, connector_instance_id: unbound },
		{
			data: { id: "unbound-only", name: "outside binding scope" },
			emitted_at: now,
			key: "unbound-only",
			stream: "top_artists",
		},
	);
	const reply = await fx.owner(
		`/v1/streams/top_artists/records/unbound-only?connector_id=${CONNECTOR_ID}&instance_id=${OWNER_A}`,
	);
	assert.equal(reply.status, 404, reply.text);
	assert.equal(
		(reply.body.error as Record<string, unknown>)?.code,
		"not_found",
	);
	assert.ok(!reply.text.includes(unbound));
});

test("record detail preserves application fields named like identity selectors", async (t) => {
	const fx = await makeFixture(t);
	const data = {
		connection_id: "application connection field",
		connector_instance_id: "application connector field",
		id: "identity-shaped-data",
		object: { connection_id: "nested application object" },
	};
	await ingestRecord(
		{ connector_id: CONNECTOR_ID, connector_instance_id: INTERNAL_A },
		{
			data,
			emitted_at: new Date().toISOString(),
			key: data.id,
			stream: "top_artists",
		},
	);
	const reply = await fx.client(
		`/v1/streams/top_artists/records/${data.id}?instance_id=${CLIENT_A}`,
	);
	assert.equal(reply.status, 200, reply.text);
	assert.deepEqual(reply.body.data, data);
	assert.equal(reply.body.instance_id, CLIENT_A);
	assertNoInternalIds(reply.text);
});

test("single-instance client detail allows an omitted instance selector", async (t) => {
	const fx = await makeFixture(t);
	const info = fx.introspection.get(CLIENT_TOKEN)!;
	const detail = (
		info.authorization_details as Array<Record<string, unknown>>
	)[0]!;
	for (const stream of detail.streams as Array<Record<string, unknown>>)
		stream.instance_ids = [INTERNAL_A];
	info.pdpp_instance_bindings = tokenBindings(fx, CLIENT_TOKEN).filter(
		(binding) => binding.instance_id === CLIENT_A,
	);
	const reply = await fx.client("/v1/streams/top_artists/records/shared");
	assert.equal(reply.status, 200, reply.text);
	assert.equal(reply.body.instance_id, CLIENT_A);
	assertNoInternalIds(reply.text);
});

test("single-instance owner scope allows an omitted instance selector", async (t) => {
	const fx = await makeFixture(t);
	fx.introspection.get(OWNER_TOKEN)!.pdpp_instance_bindings = tokenBindings(
		fx,
		OWNER_TOKEN,
	).filter((binding) => binding.instance_id === OWNER_A);
	const reply = await fx.owner(
		`/v1/streams/top_artists/records/shared?connector_id=${CONNECTOR_ID}`,
	);
	assert.equal(reply.status, 200, reply.text);
	assert.equal(reply.body.instance_id, OWNER_A);
	assertNoInternalIds(reply.text);
});

test("owner connector mismatch errors never disclose the resolved stored instance", async (t) => {
	const fx = await makeFixture(t);
	const reply = await fx.owner(
		`/v1/streams/top_artists/records/shared?connector_id=wrong-connector&instance_id=${OWNER_A}`,
	);
	assert.notEqual(reply.status, 200);
	assertNoInternalIds(reply.text);
});

test("owner connector scope narrows omission to one source while unscoped multi-source omission fails", async (t) => {
	const fx = await makeFixture(t);
	const secondConnectorId = `${CONNECTOR_ID}-second`;
	const secondSourceId = `${SOURCE_ID}-second`;
	await fx.registerSource(secondConnectorId, secondSourceId);
	const now = new Date().toISOString();
	await fx.store.upsert({
		connectorId: secondConnectorId,
		connectorInstanceId: INTERNAL_C,
		createdAt: now,
		displayName: INTERNAL_C,
		ownerSubjectId: OWNER_SUBJECT,
		sourceBinding: { fixture: INTERNAL_C },
		sourceBindingKey: INTERNAL_C,
		sourceKind: "account",
		status: "active",
		updatedAt: now,
	});
	fx.introspection.get(OWNER_TOKEN)!.pdpp_instance_bindings = [
		{ instance_id: OWNER_A, rs_instance: INTERNAL_A, source_id: SOURCE_ID },
		{
			instance_id: OWNER_C,
			rs_instance: INTERNAL_C,
			source_id: secondSourceId,
		},
	];

	const scoped = await fx.owner(
		`/v1/streams/top_artists/records/shared?connector_id=${CONNECTOR_ID}`,
	);
	assert.equal(scoped.status, 200, scoped.text);
	assert.equal(scoped.body.instance_id, OWNER_A);
	assertNoInternalIds(scoped.text);

	const unscoped = await fx.owner("/v1/streams/top_artists/records/shared");
	assert.equal(unscoped.status, 400, unscoped.text);
	assert.equal(
		(unscoped.body.error as Record<string, unknown>).code,
		"invalid_request",
	);
	assertNoInternalIds(unscoped.text);
});

test("client detail keeps selector semantics for the deprecated public alias before scope resolution", async (t) => {
	const fx = await makeFixture(t);
	for (const query of [
		`instance_id=${CLIENT_A}`,
		`connection_id=${CLIENT_A}`,
		`instance_id=${CLIENT_A}&connection_id=${CLIENT_A}`,
	]) {
		const reply = await fx.client(`/v1/streams/top_artists/records/shared?${query}`);
		assert.equal(reply.status, 200, reply.text);
		assert.equal(reply.body.instance_id, CLIENT_A);
	}
	for (const [query, status, errorCode] of [
		[`connection_id=${INTERNAL_C}`, 404, "not_found"],
		["connection_id=inst_foreign", 404, "not_found"],
		[`instance_id=${CLIENT_A}&connection_id=inst_foreign`, 400, "invalid_request"],
	] as const) {
		const reply = await fx.client(`/v1/streams/top_artists/records/shared?${query}`);
		assert.equal(reply.status, status, reply.text);
		assert.equal((reply.body.error as Record<string, unknown>)?.code, errorCode);
		assertNoInternalIds(reply.text);
	}
});

test("selector normalization leaves detail authentication failures intact", async (t) => {
	const fx = await makeFixture(t);
	for (const selector of ["instance_id", "connection_id"]) {
		for (const authorization of [undefined, "Bearer wrong-token"] as const) {
			const reply = await fx.request(
				`/v1/streams/top_artists/records/shared?${selector}=${CLIENT_A}`,
				authorization,
			);
			assert.equal(reply.status, 401, reply.text);
		}
	}
});

test("a projected field outside the grant is a 403 that names only the field the app sent", async (t) => {
	const fx = await makeFixture(t);
	const reply = await fx.client(
		`/v1/streams/top_artists/records/shared?instance_id=${CLIENT_A}&fields=id,not_a_real_field`,
	);
	assert.equal(reply.status, 403, reply.text);
	const error = reply.body.error as Record<string, unknown>;
	assert.equal(error.code, "field_not_granted");
	assert.equal(error.param, "fields");
	// The sentence names only the field the app sent that the grant lacks.
	assert.equal(error.message, "Fields are not in this grant: not_a_real_field.");
	assertNoInternalIds(reply.text);
});
