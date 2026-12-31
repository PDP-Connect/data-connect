// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { attachmentsText } from "@pdpp/display";
import { fieldPolicyOf, omitWithheldFields } from "@pdpp/operator-ui/components/views/explorer-utils";
import { mapWithConcurrency } from "../../lib/concurrency.ts";
import { type FieldCapability, getStreamMetadata, queryRecords } from "../../lib/rs-client.ts";
import type { ReadingEdge } from "./reading-view.ts";

function isBlobField({ type, role, schema }: FieldCapability): boolean {
  const properties = schema?.properties;
  return type === "blob" || role === "blob-reference" ||
    (properties !== null && typeof properties === "object" && Object.hasOwn(properties, "blob_id"));
}

function storedBlob(value: unknown, field: FieldCapability): boolean {
  if (field.role === "blob-reference" && typeof value === "string") return value.trim() !== "";
  if (!value || typeof value !== "object" || !("blob_id" in value)) return false;
  return typeof value.blob_id === "string" && value.blob_id.trim() !== "";
}

/** Read only the file-bearing children of the textless messages on this page. */
export async function readReadingFileSummaries(
  connectorId: string,
  scope: { connectionId: string; connectorInstanceId: string },
  relationships: NonNullable<ReadingEdge["readableChildren"]>,
  messageKeys: readonly string[],
  deadlineAt: number,
): Promise<ReadonlyMap<string, string>> {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>(resolve => {
    timer = setTimeout(() => {
      controller.abort();
      resolve();
    }, Math.max(0, deadlineAt - Date.now()));
  });
  const options = { ...scope, signal };
  const streamMetadata = new Map<string, ReturnType<typeof getStreamMetadata>>();
  const filesByMessage = new Map<string, Map<string, { title: unknown }>>();
  const targets = [...new Map(relationships.map(edge => [JSON.stringify([edge.stream, edge.foreignKey]), edge])).values()];
  // The list API accepts one exact value per foreign key. Use a small worker pool over this page's
  // distinct keys, sharing one metadata read per kind, and stop starting requests at the deadline.
  const jobs = [...new Set(messageKeys)].flatMap(messageKey => targets.map(target => ({ messageKey, ...target })));
  try {
    await Promise.race([
      mapWithConcurrency(jobs, 4, async ({ messageKey, stream, foreignKey }) => {
        if (signal.aborted) return;
        try {
          let read = streamMetadata.get(stream);
          if (!read) {
            read = getStreamMetadata(connectorId, stream, options);
            streamMetadata.set(stream, read);
          }
          const metadata = await read;
          const policy = fieldPolicyOf(metadata);
          const capabilities = metadata?.field_capabilities ?? {};
          if (signal.aborted || !policy || capabilities[foreignKey]?.granted !== true) return;
          const visible = Object.entries(capabilities).filter(([, field]) => field?.granted === true);
          const blobFields = visible.filter(([, field]) => isBlobField(field));
          if (!blobFields.length) return;
          const titleField = visible.find(([, field]) => field.role === "primary-title")?.[0];
          const fields = [...new Set([foreignKey, ...blobFields.map(([field]) => field), ...(titleField ? [titleField] : [])])];
          const matched = new Map<string, { title: unknown }>();
          const cursors = new Set<string>();
          let cursor: string | undefined;
          do {
            // biome-ignore lint/performance/noAwaitInLoops: The next read uses the previous page's cursor.
            const page = await queryRecords(connectorId, stream, {
              ...options, count: "none", deadlineAt, fields, filter: { [foreignKey]: messageKey }, limit: 100,
              ...(cursor ? { cursor } : {}),
            });
            if (signal.aborted) return;
            for (const record of page.data) {
              const data = omitWithheldFields(record.data, policy);
              if (data?.[foreignKey] === messageKey && blobFields.some(([key, field]) => storedBlob(data[key], field))) {
                matched.set(JSON.stringify([stream, record.id]), { title: titleField ? data[titleField] : undefined });
              }
            }
            cursor = page.has_more ? page.next_cursor : undefined;
            if (page.has_more && (!cursor || cursors.has(cursor))) return;
            if (cursor) cursors.add(cursor);
          } while (cursor);
          const files = filesByMessage.get(messageKey) ?? new Map();
          for (const [key, file] of matched) files.set(key, file);
          filesByMessage.set(messageKey, files);
        } catch {
          // A refused, missing or failed child read leaves the message's text fallback in place.
        }
      }),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
  const summaries = new Map<string, string>();
  for (const [key, files] of filesByMessage) {
    const data = [...files.keys()].sort().map(id => files.get(id));
    const summary = attachmentsText({ files: data }, [{ field: "files", nameKey: "title" }]);
    if (summary) summaries.set(key, summary);
  }
  return summaries;
}
