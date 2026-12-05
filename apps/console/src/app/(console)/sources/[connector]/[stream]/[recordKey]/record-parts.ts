// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { type FeedStream, streamFeedRole } from "@pdpp/connector-protocol";
import { buildRecordPreview, deriveDeclaredFieldTypes } from "@pdpp/display";
import {
	declaredAttachmentsFromMetadata,
	declaredRolesFromCapabilities,
} from "@pdpp/operator-ui/explore/explore-data-assembler";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import type {
	ExpandCapability,
	StreamMetadata,
	StreamRecord,
} from "../../../../lib/rs-client.ts";

/** Discovery chooses requests; only the server's expansion authority may return child data. */
export function partExpansionNames(
	streams: readonly FeedStream[],
	capabilities: ExpandCapability[],
) {
	return capabilities
		.filter(
			(capability) =>
				capability.usable === true &&
				capability.granted !== false &&
				streams.some(
					(stream) =>
						stream.name === (capability.target_stream ?? capability.stream) &&
						streamFeedRole(stream, streams) === "part",
				),
		)
		.map((capability) => capability.name);
}

/** An optional expansion must never turn a readable record into an error page. */
export async function readWithOptionalParts<T>(
	read: (names: string[]) => Promise<T>,
	names: string[],
): Promise<T> {
	try {
		return await read(names);
	} catch (error) {
		if (!names.length) {
			throw error;
		}
		return read([]);
	}
}

export function presentRecordParts(
	links: { stream: string; relation?: string; href: string }[],
	capabilities: ExpandCapability[],
	expanded: StreamRecord["expanded"] = {},
	metadata: Record<string, StreamMetadata | null> = {},
) {
	return links.map((link) => {
		const capability = capabilities.find(
			(item) => item.name === link.relation &&
				(item.target_stream ?? item.stream) === link.stream,
		);
		const value =
			capability?.usable === true && capability.granted !== false
				? expanded?.[capability.name] : undefined;
		const records = value ? ("id" in value ? [value] : value.data) : [];
		const texts: string[] = [];
		const rows: StreamRecord[] = [];
		for (const record of records) {
			const text = Object.entries(
				metadata[link.stream]?.field_capabilities ?? {},
			).flatMap(([name, field]) => {
				const value = record.data[name];
				return field.granted !== false &&
					capability?.cardinality === "has_one" &&
					field.role === "primary-title" &&
					typeof value === "string" &&
					value.trim() !== ""
					? [value.replace(/^(?:[^\S\r\n]*\r?\n)+/, "")]
					: [];
			});
			if (text.length) {
				texts.push(...text);
			} else {
				rows.push(record);
			}
		}
		const list = value && !("id" in value) ? value : null;
		const total = list?.total ?? records.length;
		return {
			...link,
			texts,
			rows: rows.slice(0, 5),
			fallback: !value || (!records.length && (Boolean(list?.has_more) || total > 0)),
			allLabel:
				rows.length > 5 || list?.has_more
					? list?.has_more && list.total === undefined
						? "All"
						: `All ${total}`
					: null,
		};
	});
}

/**
 * One record inside a conversation, shaped as the feed shapes it, so a message that carries only
 * files reads with the same words ("report.pdf and 1 more", "3 files") here as in a list.
 */
export function presentPartRow({
	child,
	connectionDisplayName,
	connectionId,
	connectorId,
	metadata,
	stream,
}: {
	child: StreamRecord;
	connectionDisplayName: string;
	connectionId: string;
	connectorId: string;
	metadata: StreamMetadata | null | undefined;
	stream: string;
}): ExplorerFeedEntry {
	const roles = declaredRolesFromCapabilities(
		Object.entries(metadata?.field_capabilities ?? {}).map(([name, field]) => ({
			name,
			granted: field.granted !== false,
			role: typeof field.role === "string" ? field.role : undefined,
			type: field.type,
		})),
	);
	return {
		connectionDisplayName,
		connectionId,
		connectorId,
		displayAt: child.emitted_at,
		displayIsSemantic: false,
		emittedAt: child.emitted_at,
		preview:
			buildRecordPreview(
				"generic",
				child.data,
				deriveDeclaredFieldTypes(metadata),
				roles,
				declaredAttachmentsFromMetadata(metadata),
			) ?? undefined,
		recordId: child.id,
		stream,
	} as ExplorerFeedEntry;
}
