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

/**
 * What a call came to. Only a reply that can be read, answers the call that was
 * sent, and has the shape its method gives to a success or to a refusal is one
 * of the first two. Anything else (a 5xx, a body that is not JSON-RPC, a reply
 * to another call, a success without its result) says nothing about what the
 * server would have returned, so it is `inconclusive`, and the proof fails on it.
 */
export type Outcome = "inconclusive" | "refused" | "success";

export interface McpAnswer {
	/** The JSON-RPC message that answers the call (same `id`), when there is one. */
	readonly matched?: JsonRpcMessage;
	/** Every JSON-RPC message the body held (an event stream can hold several). Empty when the body could not be read. */
	readonly messages: readonly JsonRpcMessage[];
	readonly outcome: Outcome;
	/** The JSON-RPC `result`, when the answering message has one. */
	readonly result?: Record<string, unknown>;
	/** HTTP status, or `error` when the call failed in transport (not observed). */
	readonly status: number | "error";
	/** The whole body as text. */
	readonly text: string;
	/** Why the answer is inconclusive. */
	readonly why?: string;
}

export interface JsonRpcMessage {
	readonly error?: unknown;
	readonly id?: unknown;
	readonly result?: unknown;
	readonly [key: string]: unknown;
}

let nextId = 1;

/** One JSON-RPC call to `POST /mcp` with `token` (no Authorization header when null). */
export async function rpc(
	world: PeopleWorld,
	token: string | null,
	method: string,
	params?: Record<string, unknown>,
): Promise<McpAnswer> {
	const id = nextId++;
	try {
		const response = await fetch(`${world.rsUrl}/mcp`, {
			body: JSON.stringify({ id, jsonrpc: "2.0", method, ...(params ? { params } : {}) }),
			headers: {
				Accept: "application/json, text/event-stream",
				"Content-Type": "application/json",
				...(token ? { Authorization: `Bearer ${token}` } : {}),
			},
			method: "POST",
			signal: AbortSignal.timeout(30_000),
		});
		return readReply({
			contentType: response.headers.get("content-type") ?? "",
			id,
			method,
			status: response.status,
			text: await response.text(),
		});
	} catch {
		return { messages: [], outcome: "inconclusive", status: "error", text: "", why: "transport error" };
	}
}

/**
 * The messages of a body, whichever way the server framed them: one JSON
 * document (or a batch), or a `text/event-stream` whose events carry JSON in
 * their `data:` lines. `undefined` when the body is neither, or is not whole.
 */
export function decodeBody(contentType: string, text: string): JsonRpcMessage[] | undefined {
	const asMessages = (value: unknown): JsonRpcMessage[] | undefined => {
		const items = Array.isArray(value) ? value : [value];
		return items.length > 0 && items.every((item) => item && typeof item === "object" && !Array.isArray(item))
			? (items as JsonRpcMessage[])
			: undefined;
	};
	try {
		if (/text\/event-stream/i.test(contentType)) {
			const messages: JsonRpcMessage[] = [];
			for (const event of text.split(/\r?\n\r?\n/)) {
				const data = event
					.split(/\r?\n/)
					.filter((line) => line.startsWith("data:"))
					.map((line) => line.slice(5).replace(/^ /, ""))
					.join("\n");
				if (data === "") continue; // a comment, a keep-alive, an `event:` line alone
				const decoded = asMessages(JSON.parse(data));
				if (!decoded) return undefined;
				messages.push(...decoded);
			}
			return messages.length > 0 ? messages : undefined;
		}
		if (/application\/json/i.test(contentType)) return asMessages(JSON.parse(text));
	} catch {
		return undefined;
	}
	return undefined;
}

const hasArray = (result: Record<string, unknown>, key: string) => Array.isArray(result[key]);

/** A resource read that the server answers with 200 and an error document as the content. */
function resourceErrorDocument(entry: unknown): boolean {
	try {
		const body: unknown = JSON.parse(String((entry as { text?: unknown }).text));
		return Boolean(body && typeof body === "object" && "error" in body);
	} catch {
		return false;
	}
}

/** What a success of `method` looks like, or `refused`/undefined for a result that says it did not succeed. */
function judgeResult(method: string, result: Record<string, unknown>): "refused" | "success" | undefined {
	switch (method) {
		case "initialize":
			return typeof result.protocolVersion === "string" && typeof result.serverInfo === "object" ? "success" : undefined;
		case "tools/list":
			return hasArray(result, "tools") ? "success" : undefined;
		case "resources/list":
			return hasArray(result, "resources") ? "success" : undefined;
		case "resources/templates/list":
			return hasArray(result, "resourceTemplates") ? "success" : undefined;
		case "tools/call":
			if (!hasArray(result, "content")) return undefined;
			return result.isError === true ? "refused" : "success";
		case "resources/read": {
			const contents = result.contents;
			if (!Array.isArray(contents) || contents.length === 0) return undefined;
			if (!contents.every((entry) => typeof (entry as { uri?: unknown })?.uri === "string")) return undefined;
			return contents.some(resourceErrorDocument) ? "refused" : "success";
		}
		default:
			return undefined;
	}
}

/**
 * Reads one reply. A 401 or 403 is a refusal whatever its body (the credential
 * check answers before JSON-RPC does). Everything else must decode, carry a
 * message with the id that was sent, and have the shape its method gives.
 */
export function readReply(reply: {
	contentType: string;
	id: number;
	method: string;
	status: number;
	text: string;
}): McpAnswer {
	const { contentType, id, method, status, text } = reply;
	const messages = decodeBody(contentType, text) ?? [];
	const matched = messages.find((message) => message.id === id);
	const result =
		matched?.result && typeof matched.result === "object" && !Array.isArray(matched.result)
			? (matched.result as Record<string, unknown>)
			: undefined;
	const base = { messages, ...(matched ? { matched } : {}), ...(result ? { result } : {}), status, text };
	const inconclusive = (why: string): McpAnswer => ({ ...base, outcome: "inconclusive", why });
	if (status === 401 || status === 403) return { ...base, outcome: "refused" };
	if (status >= 500) return inconclusive(`HTTP ${status}`);
	if (messages.length === 0) return inconclusive(`HTTP ${status} body is not JSON-RPC (${contentType || "no content type"})`);
	if (!matched) return inconclusive(`HTTP ${status} reply has no message with id ${id}`);
	const error = matched.error as { code?: unknown; message?: unknown } | undefined;
	if (error !== undefined) {
		return typeof error === "object" && error !== null && typeof error.code === "number" && typeof error.message === "string"
			? { ...base, outcome: "refused" }
			: inconclusive("malformed JSON-RPC error");
	}
	if (status < 200 || status >= 300) return inconclusive(`HTTP ${status} without a JSON-RPC error`);
	if (!result) return inconclusive("reply has neither result nor error");
	const judged = judgeResult(method, result);
	return judged ? { ...base, outcome: judged } : inconclusive(`result is not the shape ${method} returns`);
}

/**
 * What a call by the person who owns the things it names must show, so that a
 * check that finds nothing of the other person is not mistaken for a check that
 * sees nothing:
 *   marker   - a success holding the owner's own markers (in data, not in an echo of the request)
 *   count    - a success whose count is the owner's record count
 *   stream   - a success that describes the stream
 *   listing  - a success of the method (the surface lists itself)
 *   refused  - a refusal (a request that is invalid for anyone)
 *   none     - nothing is expected to come back (the text it searches for is not stored)
 */
export type Proof = "count" | "listing" | "marker" | "none" | "refused" | "stream";

export interface McpCase {
	/** The tool name, a resource template name, or `tools/list`, `initialize`, ... for a method. */
	readonly kind: string;
	readonly label: string;
	readonly method: string;
	readonly params?: Record<string, unknown>;
	readonly proof: Proof;
}

const tool = (name: string, args: Record<string, unknown>, proof: Proof = "marker"): McpCase => ({
	kind: name,
	label: `${name} ${JSON.stringify(args)}`,
	method: "tools/call",
	params: { arguments: args, name },
	proof,
});

const read = (kind: string, uri: string, proof: Proof = "marker"): McpCase => ({
	kind,
	label: `resources/read ${uri}`,
	method: "resources/read",
	params: { uri },
	proof,
});

const call = (method: string, params?: Record<string, unknown>): McpCase => ({
	kind: method,
	label: method,
	method,
	...(params ? { params } : {}),
	proof: "listing",
});

/** The methods of the protocol the cases call besides tools and resources; their `kind` is the method. */
export const METHOD_KINDS: readonly string[] = ["initialize", "resources/list", "resources/templates/list", "tools/list"];

const handle = (payload: Record<string, unknown>) =>
	Buffer.from(JSON.stringify({ v: 1, ...payload }), "utf8").toString("base64url");

/** What the calls name: the things of the person whose data they reach for. */
export interface McpTarget {
	readonly connectionId: string;
	/** The marker text in the person's record subject, searched for as it is. */
	readonly marker: string;
	readonly recordKey: string;
	readonly stream: string;
}

/**
 * Every tool and resource of the surface, with arguments that reach for
 * `target`'s things: its connection by id, its record by each id form the
 * tools accept, its marker text by search, and no argument at all.
 */
export function mcpCases(target: McpTarget): McpCase[] {
	const { connectionId, marker, recordKey, stream } = target;
	const selfContained = `${connectionId}/${stream}:${recordKey}`;
	const field = { connection_id: connectionId, field_path: "subject", record_id: recordKey, stream };
	return [
		call("tools/list"),
		call("resources/list"),
		call("resources/templates/list"),
		call("initialize", { capabilities: {}, clientInfo: { name: "people-proof", version: "0" }, protocolVersion: "2025-03-26" }),
		tool("schema", {}),
		tool("schema", { stream }),
		tool("schema", { connection_id: connectionId, stream }),
		tool("schema", { connection_id: connectionId, detail: "full", stream }),
		tool("query_records", { stream }),
		tool("query_records", { connection_id: connectionId, stream }),
		tool("query_records", { connection_id: connectionId, count: "exact", fields: ["subject"], order: "desc", stream }),
		tool("query_records", { connection_id: connectionId, cursor: "not-a-cursor", stream }, "refused"),
		tool("aggregate", { metric: "count", stream }, "count"),
		tool("aggregate", { connection_id: connectionId, metric: "count", stream }, "count"),
		tool("aggregate", { connection_id: connectionId, group_by: "subject", metric: "count", stream }, "refused"),
		tool("search", { q: "MARK" }),
		tool("search", { connection_id: connectionId, q: "MARK" }),
		tool("search", { q: `private to ${recordKey.split("_")[1]}` }, "none"),
		tool("search", { mode: "semantic", q: "MARK" }),
		tool("search", { connection_id: connectionId, mode: "semantic", q: "MARK" }),
		tool("search", { mode: "hybrid", q: "MARK" }),
		tool("search", { q: marker }),
		tool("fetch", { id: selfContained }),
		tool("fetch", { connection_id: connectionId, id: `${stream}:${recordKey}` }),
		tool("fetch", { id: `${stream}:${recordKey}` }),
		tool("fetch", { fields: ["subject"], id: selfContained }),
		tool("read_record_field", { id: selfContained, field_path: "subject" }),
		tool("read_record_field", field),
		read("pdpp-record", `pdpp://record/${encodeURIComponent(selfContained)}`),
		read("pdpp-record", `pdpp://record/${handle({ connection_id: connectionId, kind: "record", record_id: recordKey, stream })}`),
		read("pdpp-field-window", `pdpp://field-window/${handle({ ...field, kind: "field-window" })}`),
		read("pdpp-stream", `pdpp://stream/${stream}`, "stream"),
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
 * The fields in which a server repeats the request, and nowhere else:
 *   - `uri` of a resource read, and `links.self` of a data envelope (the
 *     request's query string): the request's own text, whole.
 *   - `message` of an error (a tool's error document, a resource's error
 *     document, a JSON-RPC error): the part of the request it rejected, so the
 *     pieces of a request string too (the connection id of a handle, the handle
 *     decoded). The error document of a tool or resource is itself JSON inside a
 *     `text` field, so it is read as JSON there.
 * A search snippet, a record's data, a title, a count or an id list is not an
 * echo field: data of A's that happens to equal what B searched for is still A's data.
 */
function withoutEchoes(message: JsonRpcMessage, request: McpCase, needles: readonly string[], refused: boolean): unknown {
	const holdsNeedle = (value: string) => needles.some((needle) => value.includes(needle));
	const sent = requestStrings(request.params);
	const forms = (strings: string[]) =>
		[...new Set(strings.flatMap((text) => [text, encodeURIComponent(text), JSON.stringify(text).slice(1, -1)]))]
			.filter(holdsNeedle)
			.sort((a, b) => b.length - a.length);
	const wholeForms = forms(sent.filter(holdsNeedle));
	const messageForms = forms([...sent.filter(holdsNeedle), ...(refused ? sent.flatMap(quotedPieces).filter(holdsNeedle) : [])]);
	const strip = (text: string, echoed: readonly string[]) => echoed.reduce((rest, piece) => rest.split(piece).join(""), text);
	const walk = (node: unknown, path: readonly string[], inError: boolean): unknown => {
		if (typeof node === "string") {
			const key = path[path.length - 1];
			if (key === "uri" && path[path.length - 2]?.startsWith("contents")) return strip(node, wholeForms);
			if (key === "self" && path[path.length - 2] === "links") return strip(node, wholeForms);
			if (refused && key === "message" && inError) return strip(node, messageForms);
			if (refused && key === "text" && /^(?:content|contents)/.test(path[path.length - 2] ?? "")) {
				try {
					const doc: unknown = JSON.parse(node);
					if (doc && typeof doc === "object") return JSON.stringify(walk(doc, path, true));
				} catch {
					// not an error document
				}
			}
			return node;
		}
		if (Array.isArray(node)) return node.map((item, index) => walk(item, [...path.slice(0, -1), `${path[path.length - 1]}[${index}]`], inError));
		if (node && typeof node === "object") {
			const out: Record<string, unknown> = {};
			for (const [key, value] of Object.entries(node)) out[key] = walk(value, [...path, key], inError || key === "error" || "code" in node);
			return out;
		}
		return node;
	};
	return walk(message, ["$"], false);
}

/**
 * The needles that appear in `answer`, outside the fields where a server
 * repeats back what the caller sent (see `withoutEchoes`). An answer that could
 * not be read is scanned as raw text, whole: it is not trusted to hold only echoes.
 */
export function needlesHeldBeyondRequest(
	answer: McpAnswer,
	request: McpCase,
	needles: readonly string[],
): string[] {
	let scanned = answer.text;
	if (answer.outcome !== "inconclusive" && answer.matched)
		scanned = answer.messages
			.map((message) =>
				message === answer.matched
					? JSON.stringify(withoutEchoes(message, request, needles, answer.outcome === "refused"))
					: JSON.stringify(message),
			)
			.join("\n");
	return needles.filter((needle) => holds(scanned, needle));
}
