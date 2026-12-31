// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { ExploreTimelineRecord } from "../operations/rs-explore-timeline/index.ts";
import { readableChildRelationships } from "../vendor/display/src/record/contentless-record.ts";
import { mapWithConcurrency } from "./concurrency.ts";
import type { ChildKeyRow } from "./records-child-key-index.ts";

type ChildTarget = { stream: string; foreignKey: string; titleField: string };
function asObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "string") {
    try { return asObject(JSON.parse(value)); } catch { return undefined; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function roleValue(definition: Record<string, unknown>, data: unknown, role: string): string | undefined {
  const props = asObject(asObject(definition.schema)?.properties);
  const name = Object.entries(props ?? {}).find(([, spec]) => asObject(spec)?.x_pdpp_role === role)?.[0];
  const row = asObject(data);
  const text = name && row && Object.hasOwn(row, name) ? row[name] : undefined;
  return typeof text === "string" ? text.trim() || undefined : undefined;
}

function targets(parent: Record<string, unknown>, streams: readonly Record<string, unknown>[], parentHasTitle: boolean): ChildTarget[] {
  return readableChildRelationships(parent, streams).flatMap(({ name, stream, foreignKey }) => {
    // A reverse link can supply a missing title. Preserve existing named
    // has_many previews, without treating a parent link as an expansion.
    const relations: unknown[] = Array.isArray(parent.relationships) ? parent.relationships : [];
    const isNamedList = relations.some((raw) => {
      const rel = asObject(raw);
      return rel?.cardinality === "has_many" && rel.stream === stream && rel.foreign_key === foreignKey;
    });
    if (name === null ? parentHasTitle : !isNamedList) return [];
    const child = streams.find((candidate) => candidate.name === stream);
    const props = asObject(asObject(child?.schema)?.properties);
    const titleField = Object.entries(props ?? {}).find(([, spec]) => asObject(spec)?.x_pdpp_role === "primary-title")?.[0];
    return titleField ? [{ stream, foreignKey, titleField }] : [];
  });
}

/** Only owner timeline rows reach this stage. Parent and child disclosures use the same active manifest. */
export async function projectTimelineChildLines(
  entries: readonly ExploreTimelineRecord[],
  loadManifest: (instance: string) => Promise<unknown>,
  read: (entry: ExploreTimelineRecord, target: ChildTarget) => Promise<readonly ChildKeyRow[]>,
): Promise<readonly ExploreTimelineRecord[]> {
  const manifests = new Map<string, Promise<unknown>>();
  return mapWithConcurrency([...entries], 4, async (entry) => {
    const instance = entry.connector_instance_id;
    let manifest = manifests.get(instance);
    if (!manifest) {
      manifest = loadManifest(instance);
      manifests.set(instance, manifest);
    }
    const raw = asObject(await manifest)?.streams;
    const streams = Array.isArray(raw) ? raw.flatMap((definition: unknown) => {
      const resolved = asObject(definition);
      return resolved ? [resolved] : [];
    }) : [];
    const parent = streams.find((stream) => stream.name === entry.stream);
    if (!parent) return entry;
    const title = roleValue(parent, entry.data, "primary-title");
    for (const target of targets(parent, streams, title !== undefined)) {
      // biome-ignore lint/performance/noAwaitInLoops: the first relationship bearing content wins in manifest order.
      for (const row of await read(entry, target)) {
        const data = asObject(row.record_json);
        const content = data && Object.hasOwn(data, target.titleField) ? data[target.titleField] : undefined;
        const line = typeof content === "string" ? content.trim().slice(0, 512) : undefined;
        if (line && line !== title?.slice(0, 512) && /[\p{L}\p{N}\p{S}]/u.test(line)) return { ...entry, child_line: line };
      }
    }
    return entry;
  });
}
