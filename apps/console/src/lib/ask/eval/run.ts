// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { createAskHarness } from "../harness/harness.ts";
import { realServerTransport } from "../harness/testing/real-server.ts";
import type { Model } from "../harness/types.ts";
import { userTurns } from "./cases.ts";
import { type RecordedTurn, recordExchange } from "./recording.ts";
import type { ExpectedConversation } from "./turn-format.ts";
import {
	allRecords,
	handleOf,
	lookupRecord,
	readRecordField,
	schemaMap,
	searchWorld,
} from "./world/world.ts";

export function fixtureFetch(person: string): typeof fetch {
	const json = (value: unknown, status = 200) =>
		new Response(JSON.stringify(value), {
			status,
			headers: { "content-type": "application/json" },
		});
	const absent = () =>
		json({ error: { code: "not_found", type: "not_found" } }, 404);
	return async (input) => {
		const url = new URL(
			input instanceof Request ? input.url : input.toString(),
		);
		if (url.origin !== "https://provider.test") return absent();
		if (url.pathname === "/v1/schema") return json(schemaMap(person));
		if (url.pathname === "/v1/search") {
			const result = searchWorld(person, url.searchParams.get("q") ?? "", {
				limit: Number(url.searchParams.get("limit") ?? 25),
				cursor: url.searchParams.get("cursor") ?? undefined,
			});
			return json({
				object: "list",
				hits: result.results,
				next_cursor: result.next_cursor,
			});
		}
		const match =
			/^\/v1\/streams\/([^/]+)\/records(?:\/([^/]+))?(?:\/(field-window))?$/.exec(
				url.pathname,
			);
		if (!match) return absent();
		const stream = decodeURIComponent(match[1]!),
			id = match[2] ? decodeURIComponent(match[2]) : null;
		const conn = url.searchParams.get("connection_id");
		if (!conn) return absent();
		const rows = [...allRecords(person)].filter(
			(r) => r.source.connectionId === conn && r.manifestStream.name === stream,
		);
		const wire = (r: (typeof rows)[number]) => ({
			object: "record",
			id: r.record.id,
			connection_id: conn,
			stream,
			data: r.data,
		});
		if (!id) {
			// Support the same scalar/range brackets the real MCP forwards. Do not
			// pretend that an unsupported query returned the right records.
			const filters = [...url.searchParams].filter(([key]) =>
				key.startsWith("filter["),
			);
			if (
				[...url.searchParams.keys()].some(
					(key) =>
						!key.startsWith("filter[") &&
						![
							"connection_id",
							"limit",
							"cursor",
							"order",
							"sort",
							"count",
							"fields",
						].includes(key),
				)
			)
				return json(
					{
						error: {
							code: "unsupported_fixture_query",
							type: "invalid_request",
						},
					},
					400,
				);
			let matched = rows.filter((r) =>
				filters.every(([key, value]) => {
					const filter = /^filter\[([^\]]+)\](?:\[(gte|gt|lte|lt)\])?$/.exec(
						key,
					);
					if (!filter?.[1]) return false;
					const seen = r.data[filter[1]];
					if (seen === undefined || seen === null) return false;
					if (!filter[2]) return String(seen) === value;
					const other = typeof seen === "number" ? Number(value) : value;
					const comparison =
						typeof seen === "number" && typeof other === "number"
							? seen - other
							: String(seen).localeCompare(String(other));
					switch (filter[2]) {
						case "gte":
							return comparison >= 0;
						case "gt":
							return comparison > 0;
						case "lte":
							return comparison <= 0;
						case "lt":
							return comparison < 0;
						default:
							return false;
					}
				}),
			);
			const sort = url.searchParams.get("sort");
			if (sort) {
				const field = sort.replace(/^-/, ""),
					descending =
						sort.startsWith("-") || url.searchParams.get("order") === "desc";
				matched = matched.sort(
					(a, b) =>
						String(a.data[field] ?? "").localeCompare(
							String(b.data[field] ?? ""),
						) * (descending ? -1 : 1),
				);
			}
			const start = Number(url.searchParams.get("cursor") ?? 0),
				limit = Number(url.searchParams.get("limit") ?? 25);
			if (
				!Number.isInteger(start) ||
				start < 0 ||
				!Number.isInteger(limit) ||
				limit < 1 ||
				limit > 100
			)
				return json(
					{ error: { code: "invalid_fixture_page", type: "invalid_request" } },
					400,
				);
			const next = start + limit;
			return json({
				object: "list",
				data: matched.slice(start, next).map(wire),
				has_more: next < matched.length,
				next_cursor: next < matched.length ? String(next) : null,
				...(url.searchParams.get("count") === "exact"
					? { total_count: matched.length }
					: {}),
			});
		}
		const record = lookupRecord(handleOf(conn, stream, id));
		if (!record || record.person !== person) return absent();
		if (match[3]) {
			const result = readRecordField(
				person,
				record.handle,
				url.searchParams.get("field_path") ?? "",
				{
					offset_chars: Number(url.searchParams.get("offset_chars") ?? 0),
					limit_chars: Number(url.searchParams.get("limit_chars") ?? 2048),
				},
			);
			return result ? json(result) : absent();
		}
		return json(wire(record));
	};
}
export async function runConversation(
	c: ExpectedConversation,
	model: Model,
): Promise<RecordedTurn[]> {
	const harness = createAskHarness({
		model,
		settings: () => ({ thinking: false }),
		transport: {
			fetch: realServerTransport(fixtureFetch(c.person)),
			url: "/mcp",
		},
	});
	const recording: RecordedTurn[] = [];
	for (const turn of userTurns(c)) {
		let record: RecordedTurn | undefined;
		for await (const exchange of harness.ask(turn.say))
			record = recordExchange(exchange);
		if (!record) throw new Error("harness returned no exchange");
		recording.push(record);
	}
	return recording;
}
