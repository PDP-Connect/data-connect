// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createRequire } from "node:module";
import {
  type SourceDeclaration,
  SourceDeclarationSchema,
  validateSourceDeclarationSemantics,
} from "@pdpp/reference-contract/public/source";

interface SchemaError {
  instancePath?: string;
  message?: string;
}

interface SchemaValidator {
  errors?: SchemaError[] | null;
  (value: unknown): boolean;
}

interface AjvInstance {
  compile: (schema: object) => SchemaValidator;
  errors?: SchemaError[] | null;
  validateSchema: (schema: object) => boolean;
}

type JsonObject = Record<string, unknown>;

const requireFromContract = createRequire(import.meta.resolve("@pdpp/reference-contract"));
const Ajv2020 = requireFromContract("ajv/dist/2020.js") as new (options?: JsonObject) => AjvInstance;
const addFormats = requireFromContract("ajv-formats") as (ajv: AjvInstance) => void;
const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
const validateSourceDeclarationSchema = ajv.compile(SourceDeclarationSchema);

export class InvalidSourceDeclarationError extends Error {
  readonly code = "source.declaration_invalid";
}

function cloneJson<T>(value: T): T {
  return structuredClone(value);
}

export function deepFreezeJson<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) {
      deepFreezeJson(child);
    }
    Object.freeze(value);
  }
  return value;
}

function validationMessage(): string {
  const structural = (validateSourceDeclarationSchema.errors ?? []).map(
    (error) => `${error.instancePath || "/"} ${error.message || "is invalid"}`
  );
  return structural.join("; ");
}

function assertJsonPointerTarget(reference: string, resource: unknown, path: string): void {
  let fragment: string;
  try {
    fragment = decodeURIComponent(reference.slice(1));
  } catch {
    throw new InvalidSourceDeclarationError(`${path} must be a valid local fragment reference`);
  }
  // Empty fragments and named anchors keep their existing behaviour.
  if (!fragment.startsWith("/")) {
    return;
  }
  let target = resource;
  for (const token of fragment.slice(1).split("/")) {
    const key = token.replace(/~1/g, "/").replace(/~0/g, "~");
    if (
      /~(?![01])/u.test(token) ||
      !target || typeof target !== "object" ||
      (Array.isArray(target) && !/^(0|[1-9][0-9]*)$/u.test(key)) ||
      !Object.hasOwn(target, key)
    ) {
      throw new InvalidSourceDeclarationError(`${path} must point to an existing local schema`);
    }
    target = (target as JsonObject)[key];
  }
  if (typeof target !== "boolean" && (!target || typeof target !== "object" || Array.isArray(target))) {
    throw new InvalidSourceDeclarationError(`${path} must point to an existing local schema`);
  }
}

// JSON Schema 2020-12 applicators (plus the draft-07 spellings Ajv still
// accepts), by the shape of their value. Every other keyword holds data or an
// annotation (`examples`, `default`, `const`, `enum`, ...), so a "$ref" inside
// it is a literal value, not a reference.
const SCHEMA_KEYWORDS = new Set([
  "additionalItems",
  "additionalProperties",
  "contains",
  "contentSchema",
  "else",
  "if",
  "items",
  "not",
  "propertyNames",
  "then",
  "unevaluatedItems",
  "unevaluatedProperties",
]);
const SCHEMA_ARRAY_KEYWORDS = new Set(["allOf", "anyOf", "items", "oneOf", "prefixItems"]);
const SCHEMA_MAP_KEYWORDS = new Set(["$defs", "definitions", "dependencies", "dependentSchemas", "patternProperties", "properties"]);

/** Check the local JSON Pointer references of an embedded schema without resolving remote schemas. */
export function assertLocalSchemaReferences(schema: unknown, path: string): void {
  function visitSchema(value: unknown, at: string, resource: unknown): void {
    if (!(value && typeof value === "object" && !Array.isArray(value))) {
      return;
    }
    const object = value as JsonObject;
    const currentResource = typeof object.$id === "string" ? object : resource;
    for (const [key, child] of Object.entries(object)) {
      const childPath = `${at}/${key}`;
      if (key === "$ref" || key === "$dynamicRef") {
        if (typeof child !== "string" || !child.startsWith("#")) {
          throw new InvalidSourceDeclarationError(`${childPath} must be a local fragment reference`);
        }
        assertJsonPointerTarget(child, currentResource, childPath);
      } else if (SCHEMA_ARRAY_KEYWORDS.has(key) && Array.isArray(child)) {
        for (const [index, member] of child.entries()) {
          visitSchema(member, `${childPath}/${index}`, currentResource);
        }
      } else if (SCHEMA_KEYWORDS.has(key)) {
        visitSchema(child, childPath, currentResource);
      } else if (SCHEMA_MAP_KEYWORDS.has(key) && child && typeof child === "object" && !Array.isArray(child)) {
        for (const [name, member] of Object.entries(child as JsonObject)) {
          visitSchema(member, `${childPath}/${name.replace(/~/g, "~0").replace(/\//g, "~1")}`, currentResource);
        }
      }
    }
  }
  visitSchema(schema, path, schema);
}

/** Validate the embedded schema itself, without compiling it or fetching remote schemas. */
export function requireRecordSchemaMeta(schema: object, streamName: string, path: string): void {
  let valid: boolean;
  try {
    valid = ajv.validateSchema(schema);
  } catch {
    throw new InvalidSourceDeclarationError(`Invalid stream '${streamName}' schema at ${path}: unsupported or invalid meta-schema`);
  }
  if (!valid) {
    const details = (ajv.errors ?? [])
      .map((error) => `${error.instancePath || "/"} ${error.message || "is invalid"}`)
      .join("; ");
    throw new InvalidSourceDeclarationError(`Invalid stream '${streamName}' schema at ${path}: ${details}`);
  }
}

function requireEmbeddedStreamSchemas(declaration: SourceDeclaration): void {
  for (const [index, stream] of declaration.streams.entries()) {
    if (!ajv.validateSchema(stream.schema)) {
      const details = (ajv.errors ?? [])
        .map((error) => `${error.instancePath || "/"} ${error.message || "is invalid"}`)
        .join("; ");
      throw new InvalidSourceDeclarationError(
        `Invalid SourceDeclaration stream schema at /streams/${index}/schema: ${details}`
      );
    }
    assertLocalSchemaReferences(stream.schema, `/streams/${index}/schema`);
    const properties = (stream.schema.properties ?? {}) as Record<string, unknown>;
    const required = (stream.schema.required ?? []) as string[];
    const undeclared = required.filter((name) => !Object.hasOwn(properties, name));
    if (undeclared.length > 0) {
      throw new InvalidSourceDeclarationError(`This source requires fields it does not define: ${undeclared.join(", ")}`);
    }
  }
}

/**
 * A declaration kept from an earlier release can name a time field that holds no date, such as an epoch integer. It
 * stays readable, and its stream cannot be limited by date; only a declaration offered now is refused for it.
 */
const TOLERATED_WHEN_RETAINED = "source.declaration.ineligible_consent_time_field";

/**
 * `fields: ["*"]` asks for every permitted field of the stream, in a preset as in a request (Core "Selection request",
 * Defaults). The contract's check reads the marker as a field name, so its finding for a preset that carries the marker
 * alone is set aside. Beside other fields the marker stays an unknown field.
 */
function isLoneFieldMarker(declaration: SourceDeclaration, failure: { code: string; path: string }): boolean {
  const at = /^\/selection_presets\/(\d+)\/streams\/(\d+)\/fields$/u.exec(failure.path);
  if (!at || failure.code !== "source.declaration.unknown_schema_field") return false;
  const fields = declaration.selection_presets?.[Number(at[1])]?.streams[Number(at[2])]?.fields;
  return fields?.length === 1 && fields[0] === "*";
}

function parseSourceDeclaration(value: unknown, offeredNow: boolean): SourceDeclaration {
  const candidate = cloneJson(value);
  if (!validateSourceDeclarationSchema(candidate)) {
    throw new InvalidSourceDeclarationError(`Invalid SourceDeclaration: ${validationMessage()}`);
  }
  const declaration = candidate as SourceDeclaration;
  requireEmbeddedStreamSchemas(declaration);
  const semantic = validateSourceDeclarationSemantics(declaration);
  const failures = semantic.ok ? [] : semantic.failures.filter(
    (failure) => (offeredNow || failure.code !== TOLERATED_WHEN_RETAINED) && !isLoneFieldMarker(declaration, failure)
  );
  if (failures.length > 0) {
    const details = failures.map((failure) => `${failure.path}: ${failure.code}`).join("; ");
    throw new InvalidSourceDeclarationError(`Invalid SourceDeclaration semantics: ${details}`);
  }
  return declaration;
}

/** Parse an untrusted value through the common connector/native Core boundary. */
export function requireSourceDeclaration(value: unknown): SourceDeclaration {
  return parseSourceDeclaration(value, false);
}

/** Check a declaration at the moment it is offered to this server (Core: the AS MUST reject an ineligible time field). */
export function requireOfferedSourceDeclaration(value: unknown): SourceDeclaration {
  return parseSourceDeclaration(value, true);
}

/** Validate and retain one detached immutable SourceDeclaration value. */
export function snapshotSourceDeclaration(value: unknown): SourceDeclaration {
  return deepFreezeJson(requireSourceDeclaration(value));
}
