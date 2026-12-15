// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A stream's `consent_time_field` can be a plain date (`format: "date"`) or an
 * instant (`format: "date-time"`). Core requires each time_range bound to have
 * the field's type, and forbids the authorization server from converting it.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { readShippedManifests } from "./helpers/shipped-manifests.ts";
import {
	CoreSourceAuthorizationError,
	resolveCoreSelection,
	validateCoreSelectionRequest,
} from "../server/core-source-authorization.ts";
import { sourceDeclarationFromLegacyConnectorManifest } from "../server/source-declaration-legacy-collection.ts";

const CONNECTOR_ID = "https://registry.pdpp.dev/connectors/chatgpt";
const entry = readShippedManifests().find((candidate) => candidate.file === "chatgpt.json");
assert.ok(entry, "expected the shipped ChatGPT manifest");

type TimeDeclaration = {
	selection_presets?: unknown[];
	source: unknown;
	streams: { consent_time_field?: string; name: string; schema: { properties: Record<string, unknown> } }[];
};

/** One stream whose consent_time_field has the given format. */
function declarationWithTimeFieldFormat(format: "date" | "date-time") {
	const decl = structuredClone(
		sourceDeclarationFromLegacyConnectorManifest(entry?.manifest as never, {
			connectorImplementationId: CONNECTOR_ID,
			declarationVersion: "1",
			publisherId: "https://registry.pdpp.dev",
			sourceId: CONNECTOR_ID,
		}),
	) as unknown as TimeDeclaration;
	const stream = decl.streams.find((candidate) => candidate.consent_time_field);
	assert.ok(stream, "expected a stream with a consent_time_field");
	stream.schema.properties[stream.consent_time_field as string] = { format, type: "string" };
	decl.streams = [stream];
	decl.selection_presets = [];
	return { decl, stream };
}

const rangeOf = (since: string, until: string) => ({ since, until });

/** The path a request takes: schema check, then resolution against the declaration. */
function resolve(decl: TimeDeclaration, streamName: string, time_range: { since: string; until: string }) {
	const request = validateCoreSelectionRequest({
		access_mode: "single_use",
		purpose_code: "https://pdpp.dev/purpose/personalization",
		source: decl.source,
		streams: [{ name: streamName, time_range }],
		type: "https://pdpp.dev/data-access",
	});
	return resolveCoreSelection(request, decl as never);
}

test("a full-date time_range on a date field is accepted and kept as sent", () => {
	const { decl, stream } = declarationWithTimeFieldFormat("date");
	const [resolved] = resolve(decl, stream.name, rangeOf("2026-03-01", "2026-03-03"));
	assert.deepEqual(resolved?.time_constraint, {
		field: stream.consent_time_field,
		since: "2026-03-01",
		until: "2026-03-03",
	});
});

test("a date-time time_range on a date field is refused", () => {
	const { decl, stream } = declarationWithTimeFieldFormat("date");
	assert.throws(
		() =>
			resolve(decl, stream.name, rangeOf("2026-03-01T00:00:00Z", "2026-03-03T00:00:00Z")),
		CoreSourceAuthorizationError,
	);
});

test("a full-date time_range on a date-time field is refused", () => {
	const { decl, stream } = declarationWithTimeFieldFormat("date-time");
	assert.throws(
		() =>
			resolve(decl, stream.name, rangeOf("2026-03-01", "2026-03-03")),
		CoreSourceAuthorizationError,
	);
});

test("a date-time time_range on a date-time field is accepted", () => {
	const { decl, stream } = declarationWithTimeFieldFormat("date-time");
	const [resolved] = resolve(decl, stream.name, rangeOf("2026-03-01T00:00:00Z", "2026-03-03T00:00:00Z"));
	assert.equal(resolved?.time_constraint?.since, "2026-03-01T00:00:00Z");
});
