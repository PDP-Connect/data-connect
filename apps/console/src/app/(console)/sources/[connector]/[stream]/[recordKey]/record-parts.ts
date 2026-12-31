// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { type FeedStream, streamFeedRole } from "@pdpp/connector-protocol";
import { formattedRecordText, isPageCode } from "@pdpp/display";
import { fieldPolicyOf, isFieldGranted, omitWithheldFields } from "@pdpp/operator-ui/components/views/explorer-utils";
import type {
	ExpandCapability,
	StreamMetadata,
	StreamRecord,
} from "../../../../lib/rs-client.ts";

import type { ReadingStream } from "../../../lib/reading-view.ts";

export const RECORD_PART_PREVIEW_LIMIT = 5;

/** Discovery selects the declared parts this page may preview. */
export function partExpansionNames(
	streams: readonly FeedStream[],
	capabilities: ExpandCapability[],
) {
	return capabilities
		.filter(
			(capability) =>
				capability.usable === true &&
				isFieldGranted(capability) &&
				streams.some(
					(stream) =>
						stream.name === (capability.target_stream ?? capability.stream) &&
						streamFeedRole(stream, streams) === "part",
				),
		)
		.map((capability) => capability.name);
}

/** When a child has a time order, the page can read its newest parts using the same filter as its full list. */
export function orderedRecordParts(
	capabilities: readonly ExpandCapability[],
	metadata: Readonly<Record<string, StreamMetadata | null>>,
) {
	const ordered = new Map<string, { stream: string; foreignKey: string }>();
	for (const capability of capabilities) {
		const stream = capability.target_stream ?? capability.stream;
		const foreignKey = capability.child_parent_key_field ?? capability.foreign_key;
		if (!(capability.cardinality === "has_many" && stream && foreignKey)) continue;
		const child = metadata[stream];
		if (!child || child.field_capabilities?.[foreignKey]?.granted !== true) continue;
		const hasTimeOrder = [child.cursor_field, child.consent_time_field].some(field => typeof field === "string" && field.length > 0) ||
			Object.values(child.field_capabilities).some(field => field.role === "event-time" && isFieldGranted(field));
		if (hasTimeOrder) ordered.set(capability.name, { stream, foreignKey });
	}
	return ordered;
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
	links: { stream: string; relation?: string; href: string; fullListLabel?: string }[],
	capabilities: ExpandCapability[],
	expanded: StreamRecord["expanded"] = {},
	metadata: Record<string, StreamMetadata | null> = {},
	streams: readonly ReadingStream[] = [],
) {
	return links.map((link) => {
		const capability = capabilities.find(
			(item) => item.name === link.relation &&
				(item.target_stream ?? item.stream) === link.stream,
		);
		const value =
			capability?.usable === true && isFieldGranted(capability)
				? expanded?.[capability.name] : undefined;
		const read = value ? ("id" in value ? [value] : value.data) : [];
		// A linked record's dates, previews and text all read the same scrubbed body.
		const policy = fieldPolicyOf(metadata[link.stream]);
		const records = policy
			? read.map((record) => ({ ...record, data: omitWithheldFields(record.data, policy) ?? {} }))
			: [];
		const properties = streams.find((stream) => stream.name === link.stream)?.schema?.properties;
		const texts: { text: string; markdown?: true }[] = [];
		const rows: StreamRecord[] = [];
		for (const record of records) {
			const text = Object.entries(
				metadata[link.stream]?.field_capabilities ?? {},
			).flatMap(([name, field]) => {
				const value = record.data[name];
				const schema = properties?.[name] ?? field.schema;
				return isFieldGranted(field) &&
					capability?.cardinality === "has_one" &&
					field.role === "primary-title" &&
					typeof value === "string" &&
					value.trim() !== "" &&
					!isPageCode(value, schema)
					? [{
							text: value.replace(/^(?:[^\S\r\n]*\r?\n)+/, ""),
							...(formattedRecordText(value, schema?.contentMediaType) ? { markdown: true as const } : {}),
						}]
					: [];
			});
			if (text.length) {
				texts.push(...text);
			} else {
				rows.push(record);
			}
		}
		const list = value && !("id" in value) ? value : null;
		const total = list?.total ?? read.length;
		return {
			...link,
			texts,
			rows: rows.slice(0, RECORD_PART_PREVIEW_LIMIT),
			fallback: !policy || !value || (!records.length && (Boolean(list?.has_more) || total > 0)),
			allLabel:
				rows.length > RECORD_PART_PREVIEW_LIMIT || list?.has_more
					? link.fullListLabel ?? (list?.has_more && list.total === undefined ? "All" : `All ${total}`)
					: null,
		};
	});
}
