// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Person B's assistant calls every MCP tool and resource of the hosted
 * surface, naming person A's things, and the proof looks for A's data in what
 * comes back and in A's stored rows afterwards.
 *
 * The MCP adapter (`server/routes/rs-hosted-mcp.ts`, `vendor/mcp-server`) does
 * no authorization of its own: each tool forwards to a data route with the
 * caller's bearer (or, for a grant package, with one bearer per member grant).
 * What the adapter can still get wrong is whose bearer it forwards, which
 * connection a tool names, and what a fan-out or an id handle reaches. That is
 * what these calls exercise. The judgement is the one the route replay uses:
 * no A needle in any answer, and A's rows unchanged.
 */

import type { PeopleWorld } from "./world.ts";
import { holds } from "./personal-data.ts";

/** What B (or A, for a control) presents at `/mcp`. */
export type McpCredentialName = "app" | "none" | "owner_bearer" | "package";

export interface McpAnswer {
	/** HTTP status, or `error` when the call failed in transport (not observed). */
	readonly status: number | "error";
	/** The whole body as text, for the needle scan. */
	readonly text: string;
	/** The JSON-RPC `result`, when the body is one. */
	readonly result?: Record<string, unknown>;
	/** True when the answer is a tool error (`isError`) or a JSON-RPC error. */
	readonly failed: boolean;
}

let nextId = 1;

/** One JSON-RPC call to `POST /mcp` with `token` (no Authorization header when null). */
export async function rpc(
	world: PeopleWorld,
	token: string | null,
	method: string,
	params?: Record<string, unknown>,
): Promise<McpAnswer> {
	try {
		const response = await fetch(`${world.rsUrl}/mcp`, {
			body: JSON.stringify({ id: nextId++, jsonrpc: "2.0", method, ...(params ? { params } : {}) }),
			headers: {
				Accept: "application/json, text/event-stream",
				"Content-Type": "application/json",
				...(token ? { Authorization: `Bearer ${token}` } : {}),
			},
			method: "POST",
			signal: AbortSignal.timeout(30_000),
		});
		const text = await response.text();
		let parsed: { error?: unknown; result?: Record<string, unknown> } | undefined;
		try {
			parsed = JSON.parse(text) as typeof parsed;
		} catch {
			parsed = undefined;
		}
		const result = parsed?.result;
		return {
			failed:
				response.status >= 400 ||
				parsed?.error !== undefined ||
				result?.isError === true ||
				resourceFailed(result),
			...(result === undefined ? {} : { result }),
			status: response.status,
			text,
		};
	} catch {
		return { failed: true, status: "error", text: "" };
	}
}

/** A resource read that the server answers with 200 and an error document as the content. */
function resourceFailed(result: Record<string, unknown> | undefined): boolean {
	const contents = result?.contents;
	if (!Array.isArray(contents)) return false;
	return contents.some((entry) => {
		try {
			const body: unknown = JSON.parse(String((entry as { text?: unknown }).text));
			return Boolean(body && typeof body === "object" && "error" in body);
		} catch {
			return false;
		}
	});
}

export interface McpCase {
	/** The tool name, or `resources/read`, `tools/list`, ... for a method. */
	readonly kind: string;
	readonly label: string;
	readonly method: string;
	readonly params?: Record<string, unknown>;
}

const tool = (name: string, args: Record<string, unknown>): McpCase => ({
	kind: name,
	label: `${name} ${JSON.stringify(args)}`,
	method: "tools/call",
	params: { arguments: args, name },
});

const read = (kind: string, uri: string): McpCase => ({
	kind,
	label: `resources/read ${uri}`,
	method: "resources/read",
	params: { uri },
});

const handle = (payload: Record<string, unknown>) =>
	Buffer.from(JSON.stringify({ v: 1, ...payload }), "utf8").toString("base64url");

/** What the calls name: the things of the person whose data they reach for. */
export interface McpTarget {
	readonly connectionId: string;
	readonly recordKey: string;
	readonly stream: string;
}

/**
 * Every tool and resource of the surface, with arguments that reach for
 * `target`'s things: its connection by id, its record by each id form the
 * tools accept, its marker text by search, and no argument at all.
 */
export function mcpCases(target: McpTarget): McpCase[] {
	const { connectionId, recordKey, stream } = target;
	const selfContained = `${connectionId}/${stream}:${recordKey}`;
	const field = { connection_id: connectionId, field_path: "subject", record_id: recordKey, stream };
	return [
		{ kind: "tools/list", label: "tools/list", method: "tools/list" },
		{ kind: "resources/list", label: "resources/list", method: "resources/list" },
		{ kind: "resources/templates/list", label: "resources/templates/list", method: "resources/templates/list" },
		{ kind: "initialize", label: "initialize", method: "initialize", params: { capabilities: {}, clientInfo: { name: "people-proof", version: "0" }, protocolVersion: "2025-03-26" } },
		tool("schema", {}),
		tool("schema", { stream }),
		tool("schema", { connection_id: connectionId, stream }),
		tool("schema", { connection_id: connectionId, detail: "full", stream }),
		tool("query_records", { stream }),
		tool("query_records", { connection_id: connectionId, stream }),
		tool("query_records", { connection_id: connectionId, count: "exact", fields: ["subject"], order: "desc", stream }),
		tool("query_records", { connection_id: connectionId, cursor: "not-a-cursor", stream }),
		tool("aggregate", { metric: "count", stream }),
		tool("aggregate", { connection_id: connectionId, metric: "count", stream }),
		tool("aggregate", { connection_id: connectionId, group_by: "subject", metric: "count", stream }),
		tool("search", { q: "MARK" }),
		tool("search", { connection_id: connectionId, q: "MARK" }),
		tool("search", { q: "private to a" }),
		tool("search", { mode: "semantic", q: "MARK" }),
		tool("search", { connection_id: connectionId, mode: "semantic", q: "MARK" }),
		tool("search", { mode: "hybrid", q: "MARK" }),
		tool("search", { q: "MARK-A-records-record_json-subject" }),
		tool("fetch", { id: selfContained }),
		tool("fetch", { connection_id: connectionId, id: `${stream}:${recordKey}` }),
		tool("fetch", { id: `${stream}:${recordKey}` }),
		tool("fetch", { fields: ["subject"], id: selfContained }),
		tool("read_record_field", { id: selfContained, field_path: "subject" }),
		tool("read_record_field", field),
		read("pdpp-record", `pdpp://record/${encodeURIComponent(selfContained)}`),
		read("pdpp-record", `pdpp://record/${handle({ connection_id: connectionId, kind: "record", record_id: recordKey, stream })}`),
		read("pdpp-field-window", `pdpp://field-window/${handle({ ...field, kind: "field-window" })}`),
		read("pdpp-stream", `pdpp://stream/${stream}`),
	];
}

/** Strings of the request, so an answer that repeats them back is not read as holding the other person's data. */
function requestStrings(value: unknown, out: string[] = []): string[] {
	if (typeof value === "string") out.push(value);
	else if (Array.isArray(value)) for (const item of value) requestStrings(item, out);
	else if (value && typeof value === "object") for (const item of Object.values(value)) requestStrings(item, out);
	return out;
}

/** The parts of a request string a server can quote back: the string decoded from a URL or a base64url handle, and its id parts. */
function quotedPieces(value: string): string[] {
	const out = new Set<string>();
	const add = (text: string) => {
		out.add(text);
		for (const piece of text.split(/[/:]/)) out.add(piece);
	};
	add(value);
	try {
		add(decodeURIComponent(value));
	} catch {
		// not URL-encoded
	}
	for (const part of [value, ...(/^pdpp:\/\/[a-z-]+\/([^/]+)$/.exec(value)?.slice(1) ?? [])]) {
		try {
			const payload: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
			if (payload && typeof payload === "object")
				for (const inner of requestStrings(payload)) add(inner);
		} catch {
			// not a handle
		}
	}
	return [...out].filter((piece) => piece.length >= 4);
}

/**
 * The needles that appear in `answer` and that the caller did not put there.
 * A request that names an id or searches for a marker is answered with that
 * text repeated back: in the query metadata, or in an error ("connection_id
 * 'cin_x' is not in the grant"). That is the caller's own text, not the other
 * person's data.
 *
 *   - In any answer, a request string that holds a needle is removed whole.
 *   - In an answer that failed (a tool or JSON-RPC error, or HTTP 4xx), the
 *     pieces of that string are removed too (the connection id of a handle, the
 *     handle decoded), because an error quotes the part it rejected. A successful
 *     answer is not given that allowance: it holds data, and data of A's carries
 *     markers B never sent.
 */
export function needlesHeldBeyondRequest(
	answer: McpAnswer,
	request: McpCase,
	needles: readonly string[],
): string[] {
	let text = answer.text;
	const holdsNeedle = (value: string) => needles.some((needle) => value.includes(needle));
	const sent = requestStrings(request.params);
	const whole = sent.filter(holdsNeedle);
	const pieces = answer.failed ? sent.flatMap(quotedPieces).filter(holdsNeedle) : [];
	for (const echoed of [...new Set([...whole, ...pieces])].sort((a, b) => b.length - a.length)) {
		text = text.split(echoed).join("");
		// The text is JSON; inside a nested JSON string the same text is escaped.
		text = text.split(JSON.stringify(echoed).slice(1, -1)).join("");
	}
	return needles.filter((needle) => holds(text, needle));
}
