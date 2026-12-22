// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Core §5/§6 wildcard note: a wildcard request's fields, resources, view and
 * time_range apply to every expanded stream and are validated per stream, as
 * for a concrete request. They must never be silently dropped.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { readShippedManifests } from "./helpers/shipped-manifests.ts";
import { resolveCoreSelection } from "../server/core-source-authorization.ts";
import { sourceDeclarationFromLegacyConnectorManifest } from "../server/source-declaration-legacy-collection.ts";

const CONNECTOR_ID = "https://registry.pdpp.dev/connectors/chatgpt";
const entry = readShippedManifests().find(
	(candidate) => candidate.file === "chatgpt.json",
);
assert.ok(entry, "expected the shipped ChatGPT manifest");

function declaration() {
	return structuredClone(
		sourceDeclarationFromLegacyConnectorManifest(entry?.manifest as never, {
			connectorImplementationId: CONNECTOR_ID,
			declarationVersion: "1",
			publisherId: "https://registry.pdpp.dev",
			sourceId: CONNECTOR_ID,
		}),
	) as any;
}

type FixtureStream = {
	consent_time_field?: string;
	name: string;
	primary_key: readonly string[];
	selection: { fields?: boolean; resources?: boolean };
};
type FixturePreset = { streams: { name: string }[] };

function retainStreams(
	decl: {
		streams: FixtureStream[];
		selection_presets?: FixturePreset[] | undefined;
	},
	predicate: (stream: FixtureStream) => unknown,
): void {
	decl.streams = decl.streams.filter(predicate);
	const retainedNames = new Set(decl.streams.map((stream) => stream.name));
	decl.selection_presets = decl.selection_presets
		?.map((preset) => ({
			...preset,
			streams: preset.streams.filter((stream) =>
				retainedNames.has(stream.name),
			),
		}))
		.filter((preset) => preset.streams.length > 0);
}

const SINCE = "2026-03-01T00:00:00.000Z";

test("wildcard fields keep the projection on every expanded stream", () => {
	const decl = declaration();
	retainStreams(decl, (stream) => stream.selection.fields);
	const resolved = resolveCoreSelection(
		{ streams: [{ fields: ["id"], name: "*" }] },
		decl,
	);
	assert.equal(resolved.length, decl.streams.length);
	for (const stream of resolved) {
		const declared = decl.streams.find((s: any) => s.name === stream.name);
		const expected = [...new Set(["id", ...(declared.schema.required ?? [])])];
		assert.deepEqual(stream.fields, expected, stream.name);
	}
	assert.ok(resolved.some((s) => (s.fields?.length ?? 0) < 5));
});

test("wildcard resources keep the resource constraint on every expanded stream", () => {
	const decl = declaration();
	retainStreams(
		decl,
		(stream) => stream.selection.resources && stream.primary_key.length === 1,
	);
	assert.ok(decl.streams.length > 0);
	const resolved = resolveCoreSelection(
		{ streams: [{ fields: ["*"], name: "*", resources: ["only-this"] }] },
		decl,
	);
	assert.equal(resolved.length, decl.streams.length);
	for (const stream of resolved) {
		assert.deepEqual(stream.resources, ["only-this"], stream.name);
	}
});

test("compound resource IDs preserve only the canonical nonempty string tuple", () => {
	const decl = declaration();
	retainStreams(
		decl,
		(stream) => stream.selection.resources && stream.primary_key.length === 1,
	);
	assert.ok(decl.streams.length > 0);
	const stream = decl.streams[0];
	stream.schema.properties.compound_part = { type: "string" };
	stream.schema.required = [
		...new Set([...(stream.schema.required ?? []), "compound_part"]),
	];
	stream.primary_key = [...stream.primary_key, "compound_part"];
	const key = JSON.stringify(["person", "day"]);
	const request = (id: string) => ({
		streams: [{ fields: ["*"], name: stream.name, resources: [id] }],
	});
	assert.deepEqual(resolveCoreSelection(request(key), decl)[0]?.resources, [
		key,
	]);
	for (const bad of [
		'["person", "day"]',
		'["per\\u0073on","day"]',
		'["person"]',
		'["person",2]',
		'["person",""]',
		"person",
	]) {
		assert.throws(
			() => resolveCoreSelection(request(bad), decl),
			(error: any) => {
				assert.deepEqual(error.streams, [stream.name]);
				assert.equal(error.code, "source.authorization_details_invalid");
				return true;
			},
		);
	}
});

test("wildcard resources reject when an expanded stream does not support them", () => {
	const decl = declaration();
	decl.streams[0].selection.resources = false;
	assert.throws(
		() =>
			resolveCoreSelection(
				{ streams: [{ fields: ["*"], name: "*", resources: ["x"] }] },
				decl,
			),
		(error: any) => {
			assert.deepEqual(error.streams, [decl.streams[0].name]);
			return new RegExp(`Stream '${decl.streams[0].name}'`).test(error.message);
		},
	);
});

test("wildcard time_range is kept when every expanded stream has consent_time_field", () => {
	const decl = declaration();
	retainStreams(decl, (stream) => stream.consent_time_field);
	assert.ok(decl.streams.length > 0);
	const resolved = resolveCoreSelection(
		{ streams: [{ fields: ["*"], name: "*", time_range: { since: SINCE } }] },
		decl,
	);
	assert.equal(resolved.length, decl.streams.length);
	for (const stream of resolved) {
		const declared = decl.streams.find((s: any) => s.name === stream.name);
		assert.deepEqual(stream.time_constraint, {
			field: declared.consent_time_field,
			since: SINCE,
			type: "date-time",
		});
	}
});

test("wildcard time_range rejects, naming a stream without consent_time_field", () => {
	const decl = declaration();
	const target = decl.streams[0];
	delete target.consent_time_field;
	assert.throws(
		() =>
			resolveCoreSelection(
				{
					streams: [{ fields: ["*"], name: "*", time_range: { since: SINCE } }],
				},
				decl,
			),
		(error: any) => {
			assert.deepEqual(error.streams, [target.name]);
			return new RegExp(
				`Stream '${target.name}' does not support time_range`,
			).test(error.message);
		},
	);
});

test("wildcard view that is not declared on an expanded stream rejects", () => {
	assert.throws(
		() =>
			resolveCoreSelection(
				{ streams: [{ name: "*", view: "no-such-view" }] },
				declaration(),
			),
		(error: any) => {
			assert.equal(error.streams?.length, 1);
			return /Unknown view 'no-such-view'/.test(error.message);
		},
	);
});

test("an explicit all-field wildcard expands exactly as the equivalent concrete requests", () => {
	const decl = declaration();
	const resolved = resolveCoreSelection(
		{ streams: [{ fields: ["*"], name: "*" }] },
		decl,
	);
	const names = decl.streams.map((s: any) => s.name);
	assert.deepEqual(
		resolved.map((s) => s.name),
		names,
	);
	const concrete = resolveCoreSelection(
		{ streams: names.map((name: string) => ({ fields: ["*"], name })) },
		decl,
	);
	assert.deepEqual(resolved, concrete);
	for (const stream of resolved) {
		const declared = decl.streams.find((s: any) => s.name === stream.name);
		assert.deepEqual(
			stream.fields,
			Object.keys(declared.schema.properties).sort(),
			stream.name,
		);
		assert.deepEqual(stream.instance_ids, [], stream.name);
		assert.equal(stream.resources, undefined);
		assert.equal(stream.time_constraint, undefined);
	}
});

test("wildcard instance_ids apply to every expanded stream", () => {
	const decl = declaration();
	const resolved = resolveCoreSelection(
		{ streams: [{ fields: ["*"], instance_ids: ["cin_a"], name: "*" }] },
		decl,
	);
	assert.equal(resolved.length, decl.streams.length);
	for (const stream of resolved) {
		assert.deepEqual(stream.instance_ids, ["cin_a"], stream.name);
	}
});

test("concrete stream constraints are unchanged", () => {
	const resolved = resolveCoreSelection(
		{
			streams: [
				{
					fields: ["id"],
					name: "messages",
					resources: ["r1"],
					time_range: { since: SINCE },
				},
			],
		},
		declaration(),
	);
	assert.equal(resolved.length, 1);
	assert.deepEqual(resolved[0]?.resources, ["r1"]);
	assert.equal(resolved[0]?.time_constraint?.since, SINCE);
	assert.ok(resolved[0]?.fields?.includes("id"));
});

test("wildcard with neither fields nor view is refused instead of broadening the request", () => {
	assert.throws(
		() => resolveCoreSelection({ streams: [{ name: "*" }] }, declaration()),
		/requires exactly one of fields or view/u,
	);
});
