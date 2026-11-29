// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import { validateAgainstSchema } from "./json-schema.ts";

const schema = {
	additionalProperties: false,
	properties: {
		filter: {
			additionalProperties: { anyOf: [{ type: "string" }, { type: "number" }] },
			propertyNames: { minLength: 1 },
			type: "object",
		},
		limit: { exclusiveMinimum: 0, maximum: 100, type: "integer" },
		mode: { enum: ["a", "b"], type: "string" },
		names: { items: { minLength: 1, type: "string" }, type: "array" },
		q: { minLength: 1, type: "string" },
	},
	required: ["q"],
	type: "object",
};

test("accepts a valid call", () => {
	assert.deepEqual(
		validateAgainstSchema(
			{ filter: { x: 1, y: "s" }, limit: 5, mode: "a", names: ["n"], q: "x" },
			schema,
		),
		[],
	);
});

test("says what is wrong, in plain words", () => {
	const problems = validateAgainstSchema(
		{ extra: 1, filter: { x: true }, limit: 0, mode: "c", names: [""], q: 3 },
		schema,
	);
	assert.deepEqual(problems.sort(), [
		"arguments.extra is not a known argument",
		"arguments.filter.x matches none of the allowed shapes (for example: arguments.filter.x must be string, got boolean)",
		"arguments.limit must be greater than 0",
		'arguments.mode must be one of "a", "b"',
		"arguments.names[0] must be at least 1 character long",
		"arguments.q must be string, got number",
	]);
});

test("a missing required argument is named", () => {
	assert.deepEqual(validateAgainstSchema({}, schema), [
		"arguments.q is required",
	]);
});

test("integers are not floats", () => {
	assert.equal(validateAgainstSchema({ limit: 1.5, q: "x" }, schema).length, 1);
});
