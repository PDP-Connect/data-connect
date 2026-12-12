// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { isDeepStrictEqual } from "node:util";

const REGEXP_META = /[.*+?^${}()|[\]\\]/g;
const LAST_ID_CHARACTER = /[A-Za-z0-9](?=[^A-Za-z0-9]*$)/;

/** Preserve the id's prefix, length, alphabet, and URI framing. A malformed
 * placeholder would measure input validation instead of object existence.
 */
export function unknownTarget(real: string): string {
  return real.replace(LAST_ID_CHARACTER, (character) => (character === "0" ? "1" : "0"));
}

/** Identifiers must be whole tokens: owner_b is not owner_browser. */
export function containsTarget(text: string, target: string): boolean {
  const escaped = target.replace(REGEXP_META, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9_-])${escaped}($|[^A-Za-z0-9_-])`).test(text);
}

/** A public reply is the same bytes for each person and for a caller with no session. */
export function samePublicReply(replies: readonly Uint8Array[]): boolean {
  return replies.every((reply) => Buffer.compare(Buffer.from(reply), Buffer.from(replies[0] ?? [])) === 0);
}

export interface IsolationReply {
  readonly body: unknown;
  readonly status: number;
}

/** Only the request id and the explicitly identified error echo are noise.
 * In particular, do not erase ids from successful data or strip messages,
 * timestamps, codes, nulls, or missing fields.
 */
export function normalizeReply(reply: IsolationReply, echoedIds: readonly string[]): IsolationReply {
  if (typeof reply.body === "string") {
    // A hosted page repeats the code or id the caller typed and carries a fresh form token on every response.
    // Neither says anything about whose thing was found, so a page for B's code and one for an unknown code
    // are compared with both masked. Every other part of the page stays observable.
    const masked = reply.body.replace(/(name="_csrf" value=")[^"]*"/g, '$1"');
    return { body: echoedIds.reduce((page, id) => (id ? page.replaceAll(id, "") : page), masked), status: reply.status };
  }
  function visit(value: unknown, key = ""): unknown {
    if (Array.isArray(value)) {
      return value.map((item) => visit(item));
    }
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([field, item]) => [field, field === "request_id" ? "" : visit(item, field)])
      );
    }
    // The substituted id in a message is the echoed id; other ids stay observable.
    return reply.status >= 400 && key === "message" && typeof value === "string"
      ? echoedIds.reduce((message, id) => message.replaceAll(id, ""), value)
      : value;
  }
  return { body: visit(reply.body), status: reply.status };
}

export function sameRefusal(
  other: IsolationReply,
  unknown: IsolationReply,
  otherIds: readonly string[],
  unknownIds: readonly string[]
): boolean {
  return isDeepStrictEqual(normalizeReply(other, otherIds), normalizeReply(unknown, unknownIds));
}

/** Both additions and stale entries fail: fixing a leak requires deleting its line. */
export function redDrift(
  expected: readonly string[],
  actual: readonly string[]
): {
  newRed: string[];
  noLongerRed: string[];
} {
  return {
    newRed: actual.filter((key) => !expected.includes(key)),
    noLongerRed: expected.filter((key) => !actual.includes(key)),
  };
}
