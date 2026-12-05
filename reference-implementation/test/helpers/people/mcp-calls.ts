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
 * What a call came to.
 *   success             - exactly one well-formed reply to this call, with the typed result its method returns
 *   refused             - exactly one well-formed reply to this call that says no (a JSON-RPC error, a tool error, an error document)
 *   credential_refused  - the credential check answered 401 or 403 before JSON-RPC did
 *   inconclusive        - anything else (a 5xx, a body that is not JSON-RPC, a reply to another call, two replies,
 *                         a lookalike envelope, a result of the wrong type): it says nothing about what the server
 *                         would have returned, and the proof fails on it
 */
export type Outcome = "credential_refused" | "inconclusive" | "refused" | "success";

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
	/** The longest this call may take, so a caller with a deadline can clip it. */
	timeoutMs = 30_000,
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
			signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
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

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const everyObject = (value: unknown, check: (entry: Record<string, unknown>) => boolean): boolean =>
	Array.isArray(value) && value.every((entry) => isObject(entry) && check(entry));

/**
 * One item of a tool result's `content`, by the type it names (MCP content types).
 * An unknown type, or a known one missing a field it must have, is not valid.
 */
export function validContent(item: Record<string, unknown>): boolean {
	switch (item.type) {
		case "text":
			return isString(item.text);
		case "image":
		case "audio":
			return isString(item.data) && isString(item.mimeType);
		case "resource": {
			const resource = item.resource;
			return isObject(resource) && isString(resource.uri) && (isString(resource.text) || isString(resource.blob));
		}
		case "resource_link":
			return isString(item.uri) && isString(item.name);
		default:
			return false;
	}
}

/**
 * The hits of a successful `search` answer whose own text holds `marker`: results of
 * `structuredContent.results` with an id, whose snippet or match window text (highlight
 * tags removed) contains it. A marker elsewhere in the answer is not a hit.
 */
export function hitsHolding(answer: McpAnswer, marker: string): string[] {
	if (answer.outcome !== "success") return [];
	const results = (answer.result?.structuredContent as { results?: unknown } | undefined)?.results;
	if (!Array.isArray(results)) return [];
	const plain = (value: unknown) => (isString(value) ? value.replace(/<\/?mark>/g, "") : "");
	return results.flatMap((hit) => {
		if (!isObject(hit) || !isString(hit.id) || hit.id === "") return [];
		const windows = Array.isArray(hit.match_windows) ? hit.match_windows : [];
		const texts = [hit.snippet, ...windows.map((window) => (isObject(window) ? window.text : undefined))];
		return texts.some((text) => plain(text).includes(marker)) ? [hit.id] : [];
	});
}

/** A resource read that the server answers with 200 and an error document as the content. */
function resourceErrorDocument(entry: Record<string, unknown>): boolean {
	try {
		const body: unknown = JSON.parse(String(entry.text));
		return isObject(body) && "error" in body;
	} catch {
		return false;
	}
}

/**
 * The typed result of `method`: a success only if every part the proof reads is
 * of the type the protocol gives it (a list of named tools, content items with a
 * type and their text, resource contents with an address and a body), a refusal
 * if the result itself says the call failed, and `undefined` for anything else.
 */
function judgeResult(method: string, result: Record<string, unknown>): "refused" | "success" | undefined {
	switch (method) {
		case "initialize":
			return isString(result.protocolVersion) &&
				isObject(result.capabilities) &&
				isObject(result.serverInfo) &&
				isString(result.serverInfo.name)
				? "success"
				: undefined;
		case "tools/list":
			return everyObject(result.tools, (tool) => isString(tool.name) && isObject(tool.inputSchema)) &&
				(result.nextCursor === undefined || isString(result.nextCursor))
				? "success"
				: undefined;
		case "resources/list":
			return everyObject(result.resources, (entry) => isString(entry.uri) && isString(entry.name)) &&
				(result.nextCursor === undefined || isString(result.nextCursor))
				? "success"
				: undefined;
		case "resources/templates/list":
			return everyObject(result.resourceTemplates, (entry) => isString(entry.uriTemplate) && isString(entry.name)) &&
				(result.nextCursor === undefined || isString(result.nextCursor))
				? "success"
				: undefined;
		case "tools/call": {
			const content = result.content;
			if (!Array.isArray(content) || content.length === 0) return undefined;
			if (!everyObject(content, validContent)) return undefined;
			if (result.isError !== undefined && typeof result.isError !== "boolean") return undefined;
			if (result.structuredContent !== undefined && !isObject(result.structuredContent)) return undefined;
			return result.isError === true ? "refused" : "success";
		}
		case "resources/read": {
			const contents = result.contents;
			if (!Array.isArray(contents) || contents.length === 0) return undefined;
			if (!everyObject(contents, (entry) => isString(entry.uri) && (isString(entry.text) || isString(entry.blob)))) return undefined;
			return (contents as Record<string, unknown>[]).some(resourceErrorDocument) ? "refused" : "success";
		}
		default:
			return undefined;
	}
}

/**
 * Reads one reply. A 401 or 403 is the credential check refusing (its own
 * outcome), whatever its body. Everything else must decode to messages that are
 * the one reply to this call (`jsonrpc` "2.0", this call's id, exactly one of
 * `result` and `error`) and notifications, and nothing else; the result must be
 * typed as its method says.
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
	const matches = messages.filter((message) => message.id === id);
	const matched = matches.length === 1 ? matches[0] : undefined;
	const result = matched && isObject(matched.result) ? matched.result : undefined;
	const base = { messages, ...(matched ? { matched } : {}), ...(result ? { result } : {}), status, text };
	const inconclusive = (why: string): McpAnswer => ({ ...base, outcome: "inconclusive", why });
	if (status === 401 || status === 403) return { ...base, outcome: "credential_refused" };
	if (status >= 500) return inconclusive(`HTTP ${status}`);
	if (messages.length === 0) return inconclusive(`HTTP ${status} body is not JSON-RPC (${contentType || "no content type"})`);
	// A notification has a method and no id. Any other message is not part of this reply.
	const stray = messages.filter((message) => message.id !== id && !(isString(message.method) && !("id" in message)));
	if (stray.length > 0) return inconclusive("the body holds a message that is neither the reply to this call nor a notification");
	if (matches.length === 0) return inconclusive(`HTTP ${status} reply has no message with id ${id}`);
	if (matches.length > 1) return inconclusive(`more than one reply with id ${id}`);
	if (!matched) return inconclusive("no reply");
	if (matched.jsonrpc !== "2.0") return inconclusive('the reply does not say jsonrpc "2.0"');
	const hasResult = "result" in matched;
	const hasError = "error" in matched;
	if (hasResult === hasError) return inconclusive(hasResult ? "the reply has both result and error" : "the reply has neither result nor error");
	if (hasError) {
		const error = matched.error;
		return isObject(error) && Number.isInteger(error.code) && isString(error.message)
			? { ...base, outcome: "refused" }
			: inconclusive("malformed JSON-RPC error");
	}
	if (status < 200 || status >= 300) return inconclusive(`HTTP ${status} without a JSON-RPC error`);
	if (!result) return inconclusive("the result is not an object");
	const judged = judgeResult(method, result);
	return judged ? { ...base, outcome: judged } : inconclusive(`result is not the typed result ${method} returns`);
}

/**
 * What a call by the person who owns the things it names must show, so that a
 * check that finds nothing of the other person is not mistaken for a check that
 * sees nothing:
 *   marker   - a success holding the owner's own markers (in data, not in an echo of the request)
 *   count    - a success whose count is the owner's record count
 *   schema   - a success whose structured schema names only the owner's connection and, in full detail, the stream's declared fields
 *   stream   - a success whose structured stream description is the owner's: its name, its fields with what the grant covers, and the owner's connection
 *   listing  - a success of the method (the surface lists itself)
 *   refused  - a refusal (a request that is invalid for anyone)
 *   none     - nothing is expected to come back (the text it searches for is not stored)
 */
export type Proof = "count" | "listing" | "marker" | "none" | "refused" | "schema" | "stream";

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
		tool("schema", {}, "schema"),
		tool("schema", { stream }, "schema"),
		tool("schema", { connection_id: connectionId, stream }, "schema"),
		tool("schema", { connection_id: connectionId, detail: "full", stream }, "schema"),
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

type Step = number | string;

/** Whether `path` (from the root of the reply message) is exactly `shape`, with `"#"` standing for one array index. */
const pathIs = (path: readonly Step[], shape: readonly string[]): boolean =>
	path.length === shape.length && shape.every((step, index) => (step === "#" ? typeof path[index] === "number" : path[index] === step));

/**
 * The places in the reply message where a server repeats back what the caller
 * sent, by absolute path from the root of the message, and nowhere else:
 *   - `result.contents[i].uri` of a read, when it is exactly the address that was read.
 *   - `result.structuredContent.data.links.self` of a tool's data envelope: the
 *     request's own query string, so the request's text is taken out of it.
 *   - In a refusal only, the `message` of the error: `error.message` of a
 *     JSON-RPC error, `result.structuredContent.error.message` of a tool error,
 *     and the same `message` inside the error document a tool or a resource
 *     carries as JSON text (`result.content[i].text`, `result.contents[i].text`).
 *     An error quotes the part of the request it rejected, so the pieces of a
 *     request string count too (the connection id of a handle, the handle decoded).
 * Everything else is data, wherever it sits and whatever it is called: a record
 * of A's with its own `links.self` or `uri`, a search snippet, a title, an id
 * list. Data of A's that equals what B sent or searched for is still A's data.
 */
function withoutEchoes(message: JsonRpcMessage, request: McpCase, needles: readonly string[], refused: boolean): unknown {
	const holdsNeedle = (value: string) => needles.some((needle) => value.includes(needle));
	const sent = requestStrings(request.params);
	const forms = (strings: string[]) =>
		[...new Set(strings.flatMap((text) => [text, encodeURIComponent(text), JSON.stringify(text).slice(1, -1)]))]
			.filter(holdsNeedle)
			.sort((a, b) => b.length - a.length);
	const wholeForms = forms(sent.filter(holdsNeedle));
	const messageForms = forms([...sent.filter(holdsNeedle), ...sent.flatMap(quotedPieces).filter(holdsNeedle)]);
	const strip = (text: string, echoed: readonly string[]) => echoed.reduce((rest, piece) => rest.split(piece).join(""), text);
	const requestedUri = request.method === "resources/read" ? request.params?.uri : undefined;
	const refusedMessage = (path: readonly Step[]) =>
		refused &&
		(pathIs(path, ["error", "message"]) || pathIs(path, ["result", "structuredContent", "error", "message"]));
	/** The error document a refusal carries as JSON text: only its `message` is an echo. */
	const errorDocument = (text: string): string => {
		try {
			const doc: unknown = JSON.parse(text);
			if (!isObject(doc)) return text;
			const clean = (target: Record<string, unknown>): Record<string, unknown> =>
				isString(target.message) ? { ...target, message: strip(target.message, messageForms) } : target;
			return JSON.stringify(isObject(doc.error) ? { ...doc, error: clean(doc.error) } : clean(doc));
		} catch {
			return text;
		}
	};
	const walk = (node: unknown, path: readonly Step[]): unknown => {
		if (typeof node === "string") {
			if (pathIs(path, ["result", "contents", "#", "uri"]) && node === requestedUri) return "";
			if (pathIs(path, ["result", "structuredContent", "data", "links", "self"])) return strip(node, wholeForms);
			if (refusedMessage(path)) return strip(node, messageForms);
			if (refused && (pathIs(path, ["result", "content", "#", "text"]) || pathIs(path, ["result", "contents", "#", "text"])))
				return errorDocument(node);
			return node;
		}
		if (Array.isArray(node)) return node.map((item, index) => walk(item, [...path, index]));
		if (isObject(node)) return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, walk(value, [...path, key])]));
		return node;
	};
	return walk(message, []);
}

/**
 * The needles that appear in `answer`, outside the places where a server
 * repeats back what the caller sent (see `withoutEchoes`). An answer that could
 * not be read as one reply, or that the credential check refused, is scanned as
 * raw text, whole: it is not trusted to hold only echoes.
 */
export function needlesHeldBeyondRequest(
	answer: McpAnswer,
	request: McpCase,
	needles: readonly string[],
): string[] {
	let scanned = answer.text;
	if ((answer.outcome === "success" || answer.outcome === "refused") && answer.matched)
		scanned = answer.messages
			.map((message) =>
				message === answer.matched
					? JSON.stringify(withoutEchoes(message, request, needles, answer.outcome === "refused"))
					: JSON.stringify(message),
			)
			.join("\n");
	// A search engine may wrap the words it matched in highlight tags (PostgreSQL does:
	// `<mark>MARK</mark>-<mark>A</mark>`), which splits a marker. Scan the text as sent and with
	// the tags taken out, so a highlighted snippet of A's text is still seen.
	const untagged = scanned.replace(/<\/?mark>/g, "");
	return needles.filter((needle) => holds(scanned, needle) || holds(untagged, needle));
}
