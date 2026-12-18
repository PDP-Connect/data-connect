// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import {
	CLIENT_A,
	CLIENT_B,
	INTERNAL_A,
	INTERNAL_B,
	makeFixture,
	type Reply,
} from "./helpers/pairwise-rs-read-fixture.ts";

// The owner has two connections of one source (A and B), but no usable
// binding can be built for B for this app: its grant and bindings name A
// only. Selecting B must get the auth layer's typed denial on every read
// route, never "400 Unsupported query parameter: instance_id" for the
// synthetic selector the route rewrote connection_id to.
async function fixtureWithUnusableBinding(t: Parameters<typeof makeFixture>[0]) {
	const fx = await makeFixture(t);
	const info = fx.introspection.get("pairwise-detail-client-token") as {
		authorization_details?: { streams?: { instance_ids?: string[] }[] }[];
		pdpp_instance_bindings?: unknown;
	};
	for (const detail of info.authorization_details ?? []) {
		for (const stream of detail.streams ?? []) stream.instance_ids = [INTERNAL_A];
	}
	info.pdpp_instance_bindings = (info.pdpp_instance_bindings as Record<string, unknown>[]).filter(
		(binding) => binding.rs_instance === INTERNAL_A,
	);
	return fx;
}

function assertTypedDenial(label: string, reply: Reply): void {
	assert.equal(reply.status, 403, `${label}: ${reply.text}`);
	const error = reply.body.error as Record<string, unknown>;
	assert.equal(error?.code, "grant_instance_not_allowed", `${label}: ${reply.text}`);
	assert.doesNotMatch(reply.text, /Unsupported query parameter/, label);
}

const ROUTES = [
	{ label: "schema", path: (selector: string) => `/v1/schema?stream=top_artists&${selector}` },
	{ label: "search", path: (selector: string) => `/v1/search?q=application&${selector}` },
	{ label: "records-list", path: (selector: string) => `/v1/streams/top_artists/records?${selector}` },
	{ label: "streams-list", path: (selector: string) => `/v1/streams?${selector}` },
	{ label: "stream-detail", path: (selector: string) => `/v1/streams/top_artists?${selector}` },
	{ label: "aggregate", path: (selector: string) => `/v1/streams/top_artists/aggregate?metric=count&${selector}` },
] as const;

test("selecting a connection with no usable binding returns the typed denial on schema, search and records-list", async (t) => {
	const fx = await fixtureWithUnusableBinding(t);
	for (const route of ROUTES) {
		for (const selector of [`instance_id=${CLIENT_B}`, `connection_id=${INTERNAL_B}`, `connection_id=${CLIENT_B}`]) {
			assertTypedDenial(`${route.label} ${selector}`, await fx.client(route.path(selector)));
		}
	}
});

test("a selector naming the connection with a working binding still returns 200", async (t) => {
	const fx = await fixtureWithUnusableBinding(t);
	for (const route of ROUTES) {
		for (const selector of [`instance_id=${CLIENT_A}`, `connection_id=${INTERNAL_A}`]) {
			const reply = await fx.client(route.path(selector));
			assert.equal(reply.status, 200, `${route.label} ${selector}: ${reply.text}`);
		}
	}
});

test("a malformed selector still returns its syntax error, and parameter syntax precedes the denial", async (t) => {
	const fx = await fixtureWithUnusableBinding(t);
	for (const route of ROUTES) {
		const clash = await fx.client(route.path(`instance_id=${CLIENT_A}&connection_id=${CLIENT_B}`));
		assert.equal(clash.status, 400, `${route.label} clash: ${clash.text}`);
	}
	const schema = await fx.client(`/v1/schema?stream=top_artists&bogus=1&instance_id=${CLIENT_B}`);
	assert.equal(schema.status, 400, schema.text);
	assert.match(schema.text, /Unsupported query parameter: bogus/);
	const search = await fx.client(`/v1/search?instance_id=${CLIENT_B}`);
	assert.equal(search.status, 400, search.text);
	// The records list keeps its existing order: a selector outside the grant is refused before the other
	// parameters are read, and that refusal is the typed denial, not an unsupported-parameter error.
	const records = await fx.client(`/v1/streams/top_artists/records?bogus=1&instance_id=${CLIENT_B}`);
	assert.equal(records.status, 403, records.text);
	assert.doesNotMatch(records.text, /Unsupported query parameter/);
});

test("a selector on a stream outside the grant gets the stream's own answer, not one about the selector", async (t) => {
	const fx = await makeFixture(t, { withUngrantedStream: true });
	const routes = [
		(query: string) => `/v1/streams/folders/records?${query}`,
		(query: string) => `/v1/streams/folders?${query}`,
		(query: string) => `/v1/streams/folders/aggregate?metric=count&${query}`,
	];
	for (const path of routes) {
		const plain = await fx.client(path("").replace(/[?&]$/, ""));
		for (const selector of [`instance_id=${CLIENT_A}`, `connection_id=${INTERNAL_A}`]) {
			const reply = await fx.client(path(selector));
			assert.doesNotMatch(reply.text, /Unsupported query parameter/, `${path(selector)}: ${reply.text}`);
			assert.equal(reply.status, plain.status, `${path(selector)}: ${reply.text} vs ${plain.text}`);
			assert.equal(
				(reply.body.error as Record<string, unknown> | undefined)?.code,
				(plain.body.error as Record<string, unknown> | undefined)?.code,
				path(selector),
			);
		}
	}
});

test("a refused selector still carries the reference trace id", async (t) => {
	const fx = await fixtureWithUnusableBinding(t);
	for (const route of ROUTES) {
		const reply = await fx.client(route.path(`instance_id=${CLIENT_B}`));
		assertTypedDenial(route.label, reply);
		if (route.label === "records-list") continue; // refused before the route's trace setup, as before this change
		assert.match(reply.headers.toLowerCase(), /pdpp-reference-trace-id","trc_/, `${route.label}: ${reply.headers}`);
	}
});
