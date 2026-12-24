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
	materializeCoreResolvedGrant,
	parseCoreResolvedGrant,
	resolveCoreSelection,
	validateCoreSelectionRequest,
} from "../server/core-source-authorization.ts";
import { validateCanonicalSort } from "../server/record-query-helpers.ts";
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
		streams: [{ fields: ["id"], name: streamName, time_range }],
		type: "https://pdpp.dev/data-access",
	});
	return resolveCoreSelection(request, decl as never);
}

test("public selection grammar refuses equal or reversed same-type bounds before resolution", () => {
  const { decl, stream } = declarationWithTimeFieldFormat("date");
  const validate = (since: string, until: string) => validateCoreSelectionRequest({
    access_mode: "single_use",
    purpose_code: "https://pdpp.dev/purpose/personalization",
    source: decl.source,
    streams: [{ fields: ["id"], name: stream.name, time_range: { since, until } }],
    type: "https://pdpp.dev/data-access",
  });
  assert.doesNotThrow(() => validate("2026-03-01", "2026-03-03"));
  assert.throws(() => validate("2026-03-03", "2026-03-03"), /since must be before until/);
  assert.throws(() => validate("2026-03-04", "2026-03-03"), /since must be before until/);
  assert.throws(() => validate("2026-03-03T00:00:00Z", "2026-03-03T01:00:00\u002b01:00"), /since must be before until/);
});

test("a full-date time_range on a date field is accepted and kept as sent", () => {
	const { decl, stream } = declarationWithTimeFieldFormat("date");
	const [resolved] = resolve(decl, stream.name, rangeOf("2026-03-01", "2026-03-03"));
	assert.deepEqual(resolved?.time_constraint, {
		field: stream.consent_time_field,
		since: "2026-03-01",
		type: "date",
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

// Core: the AS sets `time_constraint.type` from the field's format in the retained declaration.
test("the resolved time constraint carries the field's own type", () => {
	for (const [format, since, until] of [
		["date", "2026-03-01", "2026-03-03"],
		["date-time", "2026-03-01T00:00:00Z", "2026-03-03T00:00:00Z"],
	] as const) {
		const { decl, stream } = declarationWithTimeFieldFormat(format);
		const [resolved] = resolve(decl, stream.name, rangeOf(since, until));
		assert.equal(resolved?.time_constraint?.type, format);
	}
});

// Core: a `since` that is not before `until` is refused (equal bounds select nothing).
test("a time_range whose since is not before until is refused", () => {
	for (const [format, since, until] of [
		["date", "2026-03-03", "2026-03-03"],
		["date", "2026-03-04", "2026-03-03"],
		["date-time", "2026-03-03T00:00:00Z", "2026-03-03T00:00:00Z"],
		["date-time", "2026-03-03T00:00:00Z", "2026-03-02T00:00:00Z"],
	] as const) {
		const { decl, stream } = declarationWithTimeFieldFormat(format);
		assert.throws(() => resolve(decl, stream.name, rangeOf(since, until)), CoreSourceAuthorizationError, `${format} ${since}..${until}`);
	}
});

// Core: the AS MUST reject a `time_range` with no bound.
test("a time_range with no bound is refused, one bound is enough", () => {
	for (const format of ["date", "date-time"] as const) {
		const { decl, stream } = declarationWithTimeFieldFormat(format);
		const send = (range: object) => resolve(decl, stream.name, range as { since: string; until: string });
		assert.throws(() => send({}), CoreSourceAuthorizationError, format);
		assert.doesNotThrow(() => send({ since: format === "date" ? "2026-03-03" : "2026-03-03T00:00:00Z" }), format);
	}
});

test("a bound that is not a real full-date, or not a zoned date-time, is refused when the grant is made", () => {
	const dateField = declarationWithTimeFieldFormat("date");
	for (const bad of ["2026-02-29", "2026-13-01", "2026-3-1"]) {
		assert.throws(
			() => resolve(dateField.decl, dateField.stream.name, rangeOf(bad, "2027-01-01")),
			CoreSourceAuthorizationError,
			`${bad} is not a full-date`,
		);
	}
	const instantField = declarationWithTimeFieldFormat("date-time");
	for (const bad of [
		"2026-03-03T10:00:00", // no zone: it would be read in the server's zone
		"2026-02-29T00:00:00Z",
		"March 3, 2026",
		"2026-03-03T10:00Z",
		"2026-03-03 10:00:00Z",
	]) {
		assert.throws(
			() => resolve(instantField.decl, instantField.stream.name, rangeOf(bad, "2027-01-01T00:00:00Z")),
			CoreSourceAuthorizationError,
			`${bad} is not a zoned date-time`,
		);
	}
	assert.doesNotThrow(() =>
		resolve(instantField.decl, instantField.stream.name, rangeOf("2026-03-03T10:00:00.5+05:30", "2027-01-01T00:00:00Z")),
	);
});

// Frozen sort_field (records 5.3-4, 7-1401-4, AS-13b), beside the
// time_constraint.type freeze tests above.
const SORT_SOURCE = { id: "https://sources.example/core/github", kind: "connector" } as const;

function sortDeclaration(format: string | undefined, cursorField: string | null = "updated_at") {
  return {
    declaration_version: "github-core-v1",
    display: { name: "GitHub" },
    extensions: {},
    protocol_version: "0.1.0",
    publisher: { id: "https://publishers.example/github" },
    source: SORT_SOURCE,
    streams: [
      {
        consent_time_field: "updated_at",
        ...(cursorField ? { cursor_field: cursorField } : {}),
        name: "issues",
        primary_key: ["id"],
        schema: {
          properties: {
            id: { type: "string" },
            title: { type: "string" },
            updated_at: { ...(format ? { format } : {}), type: "string" },
          },
          required: ["id"],
          type: "object",
        },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      },
    ],
  };
}

function resolveSort(format: string | undefined, fields: string[], cursorField?: string | null) {
  const [stream] = resolveCoreSelection(
    { streams: [{ fields, name: "issues" }] },
    sortDeclaration(format, cursorField) as never
  );
  return stream;
}

test("sort_field is frozen when cursor_field is date/date-time and granted", () => {
  for (const format of ["date", "date-time"]) {
    assert.equal(resolveSort(format, ["id", "updated_at"])?.sort_field, "updated_at", format);
  }
});

test("sort_field is absent when cursor format is not date/date-time, ungranted, or undeclared", () => {
  assert.equal(resolveSort("uuid", ["id", "updated_at"])?.sort_field, undefined);
  assert.equal(resolveSort(undefined, ["id", "updated_at"])?.sort_field, undefined);
  assert.equal(resolveSort("date-time", ["id", "title"])?.sort_field, undefined);
  assert.equal(resolveSort("date-time", ["id", "updated_at"], null)?.sort_field, undefined);
});

function sortGrant(sortField: string | undefined) {
  const decl = sortDeclaration("date-time");
  return materializeCoreResolvedGrant({
    accessMode: "continuous",
    clientId: "research-app",
    expiresAt: null,
    grantId: "grant-sort-1",
    issuedAt: "2026-08-11T12:00:00Z",
    purposeCode: "https://pdpp.dev/purpose/research",
    resolvedStreams: [
      {
        fields: ["id", "updated_at"],
        instance_ids: ["opaque-1"],
        name: "issues",
        ...(sortField ? { sort_field: sortField } : {}),
      },
    ] as never,
    snapshot: {
      declaration: decl,
      declaration_version: "github-core-v1",
      source: SORT_SOURCE,
      source_sensitivity: "sensitive",
    } as never,
    subjectId: "owner-1",
  });
}

test("an issued grant carries sort_field and an old grant without it still parses", () => {
  assert.equal(parseCoreResolvedGrant(sortGrant("updated_at")).streams[0]?.sort_field, "updated_at");
  // Issuance restores sort_field, so an old grant is one stored before that.
  assert.equal(parseCoreResolvedGrant(sortGrant(undefined)).streams[0]?.sort_field, "updated_at");
  const stored = structuredClone(sortGrant("updated_at")) as { streams: { sort_field?: string }[] };
  for (const stream of stored.streams) {
    delete stream.sort_field;
  }
  const old = parseCoreResolvedGrant(stored);
  assert.equal(old.streams[0]?.sort_field, undefined);
  assert.equal(old.grant_id, "grant-sort-1");
});

test("client sort uses the frozen sort_field, not the current declaration; owner keeps declaration", () => {
  const manifest = { cursor_field: "received_at" };
  const client = { instance_ids: ["opaque-1"], sort_field: "updated_at" };
  assert.deepEqual(validateCanonicalSort("-updated_at", manifest, client), {
    direction: "DESC",
    field: "updated_at",
  });
  assert.throws(() => validateCanonicalSort("received_at", manifest, client));
  // Client grant with no frozen sort_field: nothing is sortable.
  assert.throws(() => validateCanonicalSort("received_at", manifest, { instance_ids: ["opaque-1"] }));
  // Owner read: declaration cursor_field.
  assert.deepEqual(validateCanonicalSort("received_at", manifest), {
    direction: "ASC",
    field: "received_at",
  });
});
