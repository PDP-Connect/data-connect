// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Add the frozen member to a wholly legacy grant without reserializing its approved content. */
export function upgradeGrantRequiredFields(
  text: string,
  requiredFor: (streamName: string) => readonly string[] | undefined,
): string | undefined {
  let grant: unknown;
  try {
    grant = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!object(grant) || (grant.version !== "0.1.0" && grant.version !== "0.2.0") ||
      !Array.isArray(grant.streams) || grant.streams.length === 0) {
    return undefined;
  }
  const streams: Record<string, unknown>[] = grant.streams;
  if (!streams.every((stream) => object(stream) && Array.isArray(stream.fields) &&
      Array.isArray(stream.instance_ids) && !Object.hasOwn(stream, "required_fields"))) {
    return undefined;
  }

  // JSON was already validated. Find only the closing braces of the root streams array's entries.
  // Inserting there preserves the spelling, precision and order of the other JSON members.
  const closes: number[] = [];
  let depth = 0;
  let streamArrays = 0;
  let pendingStreams = false;
  let inStreams = false;
  for (const token of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:,]/gu)) {
    const at = token.index;
    if (at === undefined) return undefined;
    const char = token[0];
    if (char[0] === '"') {
      pendingStreams = depth === 1 && JSON.parse(char) === "streams" &&
        /^\s*:/u.test(text.slice(at + char.length));
    } else if (char === "[") {
      if (depth === 1 && pendingStreams) {
        inStreams = true;
        streamArrays += 1;
      }
      pendingStreams = false;
      depth += 1;
    } else if (char === "{") {
      pendingStreams = false;
      depth += 1;
    } else if (char === "]" || char === "}") {
      if (inStreams && depth === 3 && char === "}") closes.push(at);
      if (depth === 2 && char === "]") inStreams = false;
      depth -= 1;
    } else if (char === ",") {
      pendingStreams = false;
    }
  }
  if (streamArrays !== 1 || closes.length !== streams.length) return undefined;

  let cursor = 0;
  const chunks: string[] = [];
  for (const [i, stream] of streams.entries()) {
    const close = closes[i] ?? cursor;
    const required = typeof stream.name === "string" ? requiredFor(stream.name) : undefined;
    const fields = new Set(stream.fields as unknown[]);
    chunks.push(text.slice(cursor, close), ',"required_fields":', JSON.stringify((required ?? []).filter((field) => fields.has(field))));
    cursor = close;
  }
  chunks.push(text.slice(cursor));
  return chunks.join("");
}
