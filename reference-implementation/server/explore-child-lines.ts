// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { ExploreTimelineRecord } from "../operations/rs-explore-timeline/index.ts";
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

function targets(parent: Record<string, unknown>, streams: readonly Record<string, unknown>[]): ChildTarget[] {
  const output: ChildTarget[] = [];
  const relations: unknown[] = Array.isArray(parent.relationships) ? parent.relationships : [];
  for (const raw of relations) {
    const rel = asObject(raw);
    if (rel?.cardinality !== "has_many" || typeof rel.stream !== "string" || typeof rel.foreign_key !== "string") continue;
    const child = streams.find((stream) => stream.name === rel.stream);
    const props = asObject(asObject(child?.schema)?.properties);
    const titleField = Object.entries(props ?? {}).find(([, spec]) => asObject(spec)?.x_pdpp_role === "primary-title")?.[0];
    if (titleField) output.push({ stream: rel.stream, foreignKey: rel.foreign_key, titleField });
  }
  return output;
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
    for (const target of targets(parent, streams)) {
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
