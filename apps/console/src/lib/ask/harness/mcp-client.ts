// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { JsonObject, McpFetch, ToolSpec } from "./types.ts";
import { REQUEST_TIMEOUT_MS } from "./types.ts";

/**
 * A small MCP client over Streamable HTTP: `initialize`, `tools/list`,
 * `tools/call`. The official SDK client would also pull its transport layer,
 * schema validators and OAuth code into the browser for three methods; this is
 * about 150 lines and speaks plain JSON-RPC over the host's fetch-shaped
 * transport. It knows no credentials: the host's transport adds them.
 *
 * Error mapping:
 * - HTTP 401/403 -> McpAccessEndedError (the run ends; the model is not told)
 * - other HTTP failures, network errors, timeouts, malformed replies -> McpTransportError
 * - JSON-RPC error on initialize/tools/list -> McpProtocolError
 * - JSON-RPC error on tools/call, or `isError` in the result -> a ToolOutcome with
 *   isError, so the model can read it and recover
 * - the caller's abort signal -> the original AbortError
 */

const PROTOCOL_VERSION = "2025-06-18";

export class McpAccessEndedError extends Error {
	constructor(readonly status: number) {
		super(`The server refused the request (${status}).`);
		this.name = "McpAccessEndedError";
	}
}
export class McpTransportError extends Error {
	/** What the person lost, in their words; `message` stays the exact technical line, for the report. */
	readonly plain: string;
	constructor(message: string, because: string) {
		super(message);
		this.name = "McpTransportError";
		this.plain = `DataConnect could not reach your records. ${because}`;
	}
}
export class McpProtocolError extends Error {
	constructor(
		message: string,
		readonly code?: number,
	) {
		super(message);
		this.name = "McpProtocolError";
	}
}

export interface ToolOutcome {
	isError: boolean;
	/** Machine-readable payload, kept for display only; never sent to the model. */
	structured?: unknown;
	/** The text the model gets to read. */
	text: string;
}

export interface McpClient {
	callTool(
		name: string,
		args: JsonObject,
		signal: AbortSignal,
	): Promise<ToolOutcome>;
	/** The server's own tool list, with its annotations. Fetched fresh on each call. */
	listTools(signal: AbortSignal): Promise<DiscoveredTool[]>;
}

export interface DiscoveredTool extends ToolSpec {
	annotations?:
		| { destructiveHint?: boolean; readOnlyHint?: boolean }
		| undefined;
}

/** How much of an HTTP error body is shown. */
const SERVER_WORDS_CHARS = 200;

export function createMcpClient(options: {
	fetch: McpFetch;
	requestTimeoutMs?: number;
	url: string;
}): McpClient {
	const timeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
	let nextId = 1;
	let sessionId: string | null = null;
	let initialized: Promise<void> | null = null;

	async function post(
		message: JsonObject,
		signal: AbortSignal,
	): Promise<Response> {
		const headers: Record<string, string> = {
			accept: "application/json, text/event-stream",
			"content-type": "application/json",
			"mcp-protocol-version": PROTOCOL_VERSION,
		};
		if (sessionId) {
			headers["mcp-session-id"] = sessionId;
		}
		const timeout = AbortSignal.timeout(timeoutMs);
		const began = Date.now();
		const call = describeCall(message);
		const elapsed = () => `${((Date.now() - began) / 1000).toFixed(1)} s`;
		try {
			const response = await options.fetch(options.url, {
				body: JSON.stringify(message),
				headers,
				method: "POST",
				signal: AbortSignal.any([signal, timeout]),
			});
			sessionId = response.headers.get("mcp-session-id") ?? sessionId;
			if (response.status === 401 || response.status === 403) {
				throw new McpAccessEndedError(response.status);
			}
			if (!response.ok && response.status !== 202) {
				const said = await response
					.text()
					.then((body) => body.trim().slice(0, SERVER_WORDS_CHARS))
					.catch(() => "");
				throw new McpTransportError(
					`The server answered ${response.status} to the ${call} (${elapsed()})${said ? `: ${said}` : "."}`,
					"The server answered with an error.",
				);
			}
			return response;
		} catch (error) {
			if (signal.aborted) {
				throw signal.reason instanceof Error ? signal.reason : abortError();
			}
			if (
				error instanceof McpAccessEndedError ||
				error instanceof McpTransportError
			) {
				throw error;
			}
			throw new McpTransportError(
				timeout.aborted
					? `The server took too long to answer the ${call} (${elapsed()}).`
					: `The server did not answer the ${call}: the connection failed before any reply (${elapsed()}).`,
				timeout.aborted
					? "It took too long to answer."
					: "The connection failed before any reply.",
			);
		}
	}

	async function rpc(
		method: string,
		params: JsonObject | undefined,
		signal: AbortSignal,
	): Promise<JsonObject> {
		const id = nextId++;
		const response = await post(
			{ id, jsonrpc: "2.0", method, ...(params ? { params } : {}) },
			signal,
		);
		let text: string;
		try {
			text = await response.text();
		} catch {
			if (signal.aborted) {
				throw signal.reason instanceof Error ? signal.reason : abortError();
			}
			throw new McpTransportError(
				"The reply was cut off.",
				"The reply was cut off.",
			);
		}
		const reply = pickReply(
			text,
			response.headers.get("content-type") ?? "",
			id,
		);
		if (!reply) {
			throw new McpTransportError(
				"The server's reply was not understood.",
				"Its reply could not be read.",
			);
		}
		if (reply.error && typeof reply.error === "object") {
			const e = reply.error as JsonObject;
			throw new McpProtocolError(
				String(e.message ?? "Request failed"),
				typeof e.code === "number" ? e.code : undefined,
			);
		}
		return (reply.result ?? {}) as JsonObject;
	}

	function ensureInitialized(signal: AbortSignal): Promise<void> {
		initialized ??= (async () => {
			await rpc(
				"initialize",
				{
					capabilities: {},
					clientInfo: { name: "ask", version: "0" },
					protocolVersion: PROTOCOL_VERSION,
				},
				signal,
			);
			await post(
				{ jsonrpc: "2.0", method: "notifications/initialized" },
				signal,
			);
		})().catch((error) => {
			initialized = null;
			throw error;
		});
		return initialized;
	}

	return {
		async listTools(signal) {
			await ensureInitialized(signal);
			const tools: DiscoveredTool[] = [];
			let cursor: string | undefined;
			for (let page = 0; page < 20; page++) {
				const result = await rpc(
					"tools/list",
					cursor ? { cursor } : undefined,
					signal,
				);
				for (const raw of Array.isArray(result.tools) ? result.tools : []) {
					const tool = toDiscoveredTool(raw);
					if (tool) {
						tools.push(tool);
					}
				}
				cursor =
					typeof result.nextCursor === "string" ? result.nextCursor : undefined;
				if (!cursor) {
					break;
				}
			}
			return tools;
		},

		async callTool(name, args, signal) {
			await ensureInitialized(signal);
			try {
				const result = await rpc(
					"tools/call",
					{ arguments: args, name },
					signal,
				);
				return outcomeFromResult(result);
			} catch (error) {
				if (error instanceof McpProtocolError) {
					return { isError: true, text: `Error: ${error.message}` };
				}
				throw error;
			}
		},
	};
}

/** What the person reads about a request in a failure: "search call" for a tool call, "initialize request" otherwise. */
function describeCall(message: JsonObject): string {
	const params = message.params as JsonObject | undefined;
	return message.method === "tools/call" && typeof params?.name === "string"
		? `${params.name} call`
		: `${String(message.method)} request`;
}

function toDiscoveredTool(raw: unknown): DiscoveredTool | null {
	if (!raw || typeof raw !== "object") {
		return null;
	}
	const t = raw as JsonObject;
	if (typeof t.name !== "string" || t.name.length === 0) {
		return null;
	}
	const annotations =
		t.annotations && typeof t.annotations === "object"
			? (t.annotations as DiscoveredTool["annotations"])
			: undefined;
	return {
		annotations,
		description: typeof t.description === "string" ? t.description : "",
		inputSchema:
			t.inputSchema && typeof t.inputSchema === "object"
				? (t.inputSchema as JsonObject)
				: { type: "object" },
		name: t.name,
	};
}

function outcomeFromResult(result: JsonObject): ToolOutcome {
	const parts: string[] = [];
	for (const block of Array.isArray(result.content) ? result.content : []) {
		const b = block as JsonObject;
		parts.push(
			b.type === "text" && typeof b.text === "string"
				? b.text
				: `[${String(b.type ?? "unknown")} content not shown]`,
		);
	}
	let text = parts.join("\n");
	if (text.length === 0 && result.structuredContent !== undefined) {
		text = JSON.stringify(result.structuredContent);
	}
	return {
		isError: result.isError === true,
		structured: result.structuredContent,
		text,
	};
}

/** The reply to request `id`, from a JSON body or a `text/event-stream` body. */
function pickReply(
	text: string,
	contentType: string,
	id: number,
): JsonObject | null {
	const candidates: unknown[] = [];
	if (contentType.includes("text/event-stream")) {
		for (const event of text.split(/\r?\n\r?\n/)) {
			const data = event
				.split(/\r?\n/)
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice(5).replace(/^ /, ""))
				.join("\n");
			if (data) {
				candidates.push(safeParse(data));
			}
		}
	} else {
		candidates.push(safeParse(text));
	}
	for (const candidate of candidates.flat()) {
		if (
			candidate &&
			typeof candidate === "object" &&
			(candidate as JsonObject).id === id
		) {
			return candidate as JsonObject;
		}
	}
	return null;
}

function safeParse(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

function abortError(): Error {
	return new DOMException("Aborted", "AbortError");
}

export function isAbortError(error: unknown): boolean {
	return error instanceof Error && error.name === "AbortError";
}
