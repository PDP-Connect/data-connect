// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { isDeepStrictEqual } from "node:util";

export interface IsolationReply {
	readonly status: number;
	readonly body: unknown;
}

/** Only the request id and the explicitly identified error echo are noise.
 * In particular, do not erase ids from successful data or strip messages,
 * timestamps, codes, nulls, or missing fields.
 */
export function normalizeReply(reply: IsolationReply, echoedId: string): IsolationReply {
	function visit(value: unknown, error: boolean): unknown {
		if (Array.isArray(value)) return value.map((item) => visit(item, error));
		if (value !== null && typeof value === "object") {
			return Object.fromEntries(Object.entries(value).map(([key, item]) => [
				key,
				key === "request_id" ? "" : visit(item, error || key === "error"),
			]));
		}
		return error && typeof value === "string" && echoedId.length > 0
			? value.replaceAll(echoedId, "")
			: value;
	}
	return { status: reply.status, body: visit(reply.body, reply.status >= 400) };
}

export function sameRefusal(
	other: IsolationReply,
	unknown: IsolationReply,
	otherId: string,
	unknownId: string,
): boolean {
	return isDeepStrictEqual(normalizeReply(other, otherId), normalizeReply(unknown, unknownId));
}

/** Both additions and stale entries fail: fixing a leak requires deleting its line. */
export function redDrift(expected: readonly string[], actual: readonly string[]): {
	newRed: string[];
	noLongerRed: string[];
} {
	return {
		newRed: actual.filter((key) => !expected.includes(key)),
		noLongerRed: expected.filter((key) => !actual.includes(key)),
	};
}
