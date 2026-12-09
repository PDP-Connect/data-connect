// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { countWords } from "@pdpp/display/plain-words";
import type { JsonObject } from "./types.ts";

/**
 * Strict validator for the JSON Schema keywords MCP servers emit for tool
 * inputs (type, enum, const, required, properties, additionalProperties,
 * propertyNames, items, anyOf/oneOf/allOf, bounds, pattern). Hand-written
 * because Ajv compiles schemas with `new Function`, which a strict content
 * security policy blocks, and costs roughly 35 KB gzipped. Unknown keywords
 * are ignored; known ones are enforced. Returns plain-language problems for
 * the model to read, or an empty list.
 */
export function validateAgainstSchema(
	value: unknown,
	schema: unknown,
	path = "arguments",
): string[] {
	if (schema === true || schema === undefined || schema === null) {
		return [];
	}
	if (schema === false) {
		return [`${path} is not allowed`];
	}
	if (typeof schema !== "object") {
		return [];
	}
	const s = schema as JsonObject;
	const problems: string[] = [];

	if (Array.isArray(s.allOf)) {
		for (const sub of s.allOf) {
			problems.push(...validateAgainstSchema(value, sub, path));
		}
	}
	for (const key of ["anyOf", "oneOf"] as const) {
		const branches = s[key];
		if (Array.isArray(branches) && branches.length > 0) {
			const results = branches.map((sub) =>
				validateAgainstSchema(value, sub, path),
			);
			const passing = results.filter((r) => r.length === 0).length;
			if (passing === 0 || (key === "oneOf" && passing > 1)) {
				const first = results.find((r) => r.length > 0)?.[0];
				problems.push(
					passing === 0
						? `${path} matches none of the allowed shapes${first ? ` (for example: ${first})` : ""}`
						: `${path} matches more than one of the allowed shapes`,
				);
			}
		}
	}
	if ("const" in s && !sameJson(value, s.const)) {
		problems.push(`${path} must be ${JSON.stringify(s.const)}`);
	}
	if (
		Array.isArray(s.enum) &&
		!s.enum.some((option) => sameJson(value, option))
	) {
		problems.push(
			`${path} must be one of ${s.enum.map((option) => JSON.stringify(option)).join(", ")}`,
		);
	}

	const types = s.type === undefined ? null : ([] as unknown[]).concat(s.type);
	if (types && !types.some((t) => hasType(value, t))) {
		problems.push(
			`${path} must be ${types.join(" or ")}, got ${describeType(value)}`,
		);
		return problems;
	}

	if (typeof value === "string") {
		problems.push(...checkString(value, s, path));
	} else if (typeof value === "number") {
		problems.push(...checkNumber(value, s, path));
	} else if (Array.isArray(value)) {
		problems.push(...checkArray(value, s, path));
	} else if (value !== null && typeof value === "object") {
		problems.push(...checkObject(value as JsonObject, s, path));
	}
	return problems;
}

function checkString(value: string, s: JsonObject, path: string): string[] {
	const problems: string[] = [];
	if (typeof s.minLength === "number" && value.length < s.minLength) {
		problems.push(
			`${path} must be at least ${countWords(s.minLength, { one: "character", other: "characters" }, "en-US")} long`,
		);
	}
	if (typeof s.maxLength === "number" && value.length > s.maxLength) {
		problems.push(`${path} must be at most ${s.maxLength} characters long`);
	}
	if (typeof s.pattern === "string") {
		try {
			if (!new RegExp(s.pattern, "u").test(value)) {
				problems.push(`${path} must match the pattern ${s.pattern}`);
			}
		} catch {
			// A pattern this engine cannot compile is the server's problem, not the model's.
		}
	}
	return problems;
}

function checkNumber(value: number, s: JsonObject, path: string): string[] {
	const problems: string[] = [];
	if (typeof s.minimum === "number" && value < s.minimum) {
		problems.push(`${path} must be at least ${s.minimum}`);
	}
	if (typeof s.maximum === "number" && value > s.maximum) {
		problems.push(`${path} must be at most ${s.maximum}`);
	}
	if (typeof s.exclusiveMinimum === "number" && value <= s.exclusiveMinimum) {
		problems.push(`${path} must be greater than ${s.exclusiveMinimum}`);
	}
	if (typeof s.exclusiveMaximum === "number" && value >= s.exclusiveMaximum) {
		problems.push(`${path} must be less than ${s.exclusiveMaximum}`);
	}
	return problems;
}

function checkArray(value: unknown[], s: JsonObject, path: string): string[] {
	const problems: string[] = [];
	if (typeof s.minItems === "number" && value.length < s.minItems) {
		problems.push(`${path} must have at least ${s.minItems} items`);
	}
	if (typeof s.maxItems === "number" && value.length > s.maxItems) {
		problems.push(`${path} must have at most ${s.maxItems} items`);
	}
	if (s.items !== undefined && !Array.isArray(s.items)) {
		value.forEach((item, index) => {
			problems.push(
				...validateAgainstSchema(item, s.items, `${path}[${index}]`),
			);
		});
	}
	return problems;
}

function checkObject(value: JsonObject, s: JsonObject, path: string): string[] {
	const problems: string[] = [];
	const properties = (s.properties ?? {}) as JsonObject;
	for (const name of Array.isArray(s.required) ? s.required : []) {
		if (typeof name === "string" && !(name in value)) {
			problems.push(`${path}.${name} is required`);
		}
	}
	for (const [name, item] of Object.entries(value)) {
		const where = `${path}.${name}`;
		if (s.propertyNames !== undefined) {
			for (const problem of validateAgainstSchema(
				name,
				s.propertyNames,
				`${path} key "${name}"`,
			)) {
				problems.push(problem);
			}
		}
		if (name in properties) {
			problems.push(...validateAgainstSchema(item, properties[name], where));
		} else if (s.additionalProperties === false) {
			problems.push(`${where} is not a known argument`);
		} else if (
			s.additionalProperties !== undefined &&
			s.additionalProperties !== true
		) {
			problems.push(
				...validateAgainstSchema(item, s.additionalProperties, where),
			);
		}
	}
	return problems;
}

function hasType(value: unknown, type: unknown): boolean {
	switch (type) {
		case "string":
			return typeof value === "string";
		case "number":
			return typeof value === "number" && Number.isFinite(value);
		case "integer":
			return typeof value === "number" && Number.isInteger(value);
		case "boolean":
			return typeof value === "boolean";
		case "null":
			return value === null;
		case "array":
			return Array.isArray(value);
		case "object":
			return (
				value !== null && typeof value === "object" && !Array.isArray(value)
			);
		default:
			return true;
	}
}

function describeType(value: unknown): string {
	if (value === null) {
		return "null";
	}
	return Array.isArray(value) ? "an array" : typeof value;
}

function sameJson(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}
