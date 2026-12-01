// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { JsonObject, ToolSpec } from "./types.ts";

/**
 * What the model reads about each tool. "full" is what the server sent.
 * "short" is the tool's name, the first sentence of its description, and its
 * parameters' names, types and allowed values. Required inputs keep their
 * first sentence so the model can tell values of the same type apart.
 */
export type ToolDescriptionMode = "full" | "short";

const MAX_SHORT_DESCRIPTION = 200;
const KEPT_WITH_VALUES = ["const", "enum", "type"] as const;
const SCHEMA_LISTS = ["allOf", "anyOf", "oneOf"] as const;
const SCHEMA_TABLES = ["$defs", "definitions", "properties"] as const;
const ABBREVIATIONS = /(?:\be\.g|\bi\.e|\betc|\bvs|\bcf)$/i;

/** The description up to the end of its first sentence. */
export function firstSentence(description: string): string {
  const text = description.trim();
  const paragraph = text.split(/\n\s*\n/, 1)[0] ?? text;
  let end = paragraph.length;
  for (const match of paragraph.matchAll(/[.!?](?=\s|$)/g)) {
    const at = match.index ?? 0;
    if (!ABBREVIATIONS.test(paragraph.slice(0, at))) {
      end = at + 1;
      break;
    }
  }
  const sentence = paragraph.slice(0, end).replace(/\s+/g, " ").trim();
  return sentence.length > MAX_SHORT_DESCRIPTION
    ? `${sentence.slice(0, MAX_SHORT_DESCRIPTION - 1).trimEnd()}…`
    : sentence;
}

/** Keep the input shape, including the value schema of a field-keyed filter. */
function shortenSchema(schema: unknown, keepDescription = false): unknown {
  if (Array.isArray(schema)) {
    return schema.map((child) => shortenSchema(child));
  }
  if (schema === null || typeof schema !== "object") {
    return schema;
  }
  const source = schema as JsonObject;
  const out: JsonObject = {};
  if (keepDescription && typeof source.description === "string") {
    out.description = firstSentence(source.description);
  }
  for (const key of KEPT_WITH_VALUES) {
    if (key in source) {
      out[key] = source[key];
    }
  }
  if (typeof source.$ref === "string") {
    out.$ref = source.$ref;
  }
  const required = Array.isArray(source.required) ? source.required : undefined;
  if (required) {
    out.required = required;
  }
  if (source.additionalProperties && typeof source.additionalProperties === "object") {
    out.additionalProperties = shortenSchema(source.additionalProperties);
  }
  if ("items" in source) {
    out.items = shortenSchema(source.items);
  }
  for (const key of SCHEMA_LISTS) {
    if (Array.isArray(source[key])) {
      out[key] = source[key].map((child) => shortenSchema(child));
    }
  }
  for (const key of SCHEMA_TABLES) {
    const table = source[key];
    if (table && typeof table === "object" && !Array.isArray(table)) {
      out[key] = Object.fromEntries(
        Object.entries(table).map(([name, sub]) => {
          const requiredInput = key === "properties" && required?.includes(name) === true;
          return [name, shortenSchema(sub, requiredInput)];
        })
      );
    }
  }
  return out;
}

/** Pure function of one tool as `tools/list` returned it. Never used to check calls. */
export function shortenTool(tool: ToolSpec): ToolSpec {
  return {
    description: firstSentence(tool.description),
    inputSchema: shortenSchema(tool.inputSchema) as JsonObject,
    name: tool.name,
  };
}

/** Every object's keys in sorted order, so the same tool always becomes the same bytes. */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, sub]) => [key, sortKeys(sub)])
  );
}

/**
 * The tools as the model is given them: in the chosen mode, sorted by name,
 * with sorted keys and a sorted `required` list. The same server tools always
 * produce the same bytes, whatever order the server listed them in.
 */
export function toolsForModel(tools: readonly ToolSpec[], mode: ToolDescriptionMode = "full"): ToolSpec[] {
  return tools
    .map((tool) => (mode === "short" ? shortenTool(tool) : tool))
    .map((tool) => sortKeys(sortRequired(tool)) as ToolSpec)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function sortRequired<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(sortRequired) as T;
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  const out: JsonObject = {};
  for (const [key, sub] of Object.entries(value as JsonObject)) {
    out[key] =
      key === "required" && Array.isArray(sub) && sub.every((s) => typeof s === "string")
        ? [...sub].sort()
        : sortRequired(sub);
  }
  return out as T;
}

/** Characters per token used everywhere in this harness: a rough size, not a tokenizer. */
const CHARACTERS_PER_TOKEN = 4;

/** Rough tokens a model reads for these tools (about 4 characters each), before its own template. */
export function estimateToolPromptTokens(tools: readonly ToolSpec[], mode: ToolDescriptionMode): number {
  const characters = toolsForModel(tools, mode).reduce((sum, tool) => sum + JSON.stringify(tool).length, 0);
  return Math.round(characters / CHARACTERS_PER_TOKEN);
}

/**
 * Identifies the bytes that start every model turn of a conversation: the
 * system prompt, then the tools. A change here means a cache of the prompt
 * cannot be reused. A fast non-cryptographic hash (cyrb53): this is a cache
 * key, not a security boundary.
 */
export function prefixKeyOf(systemPrompt: string, modelTools: readonly ToolSpec[]): string {
  const bytes = JSON.stringify([systemPrompt, modelTools]);
  let h1 = 0xde_ad_be_ef;
  let h2 = 0x41_c6_ce_57;
  for (let i = 0; i < bytes.length; i++) {
    const code = bytes.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2_654_435_761);
    h2 = Math.imul(h2 ^ code, 1_597_334_677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2_246_822_507) ^ Math.imul(h2 ^ (h2 >>> 13), 3_266_489_909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2_246_822_507) ^ Math.imul(h1 ^ (h1 >>> 13), 3_266_489_909);
  return `${(h2 >>> 0).toString(16).padStart(8, "0")}${(h1 >>> 0).toString(16).padStart(8, "0")}`;
}
