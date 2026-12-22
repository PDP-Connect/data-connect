// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export interface StoredResourceRef {
  source_id: string;
  stream: string;
  record_id: string;
}
export interface ReferringRow {
  data: unknown;
  storedInstanceId: string;
  handle: string | null;
}
export interface RefTargetRule {
  resources: readonly string[] | null;
  keyReadable: boolean;
  accepts(data: unknown): boolean;
}
export interface ResourceRefScope {
  sourceId: string | null;
  targetFor(stream: string, storedInstanceId: string): RefTargetRule | null;
}
/**
 * The route supplies only stream-instance rules already authorized by the
 * requesting owner or the same client grant. Never infer a rule from a
 * neighboring stream, a different instance, or a default. Ambiguous duplicate
 * bindings are denied rather than combined.
 */
export function buildResourceRefScope(
  sourceId: string | null,
  authorized: readonly { stream: string; storedInstanceId: string; rule: RefTargetRule }[]
): ResourceRefScope {
  const byInstance = new Map<string, Map<string, RefTargetRule | null>>();
  for (const { stream, storedInstanceId, rule } of authorized) {
    if (!stream || !storedInstanceId) continue;
    let byStream = byInstance.get(storedInstanceId);
    if (!byStream) byInstance.set(storedInstanceId, byStream = new Map());
    byStream.set(stream, byStream.has(stream) ? null : rule);
  }
  return {
    sourceId,
    targetFor: (stream, storedInstanceId) => byInstance.get(storedInstanceId)?.get(stream) ?? null,
  };
}

export type RefLookup = (
  storedInstanceId: string, stream: string, recordKeys: readonly string[]
) => Promise<ReadonlyMap<string, unknown>>;

function plain(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function isStoredResourceRef(value: unknown): value is StoredResourceRef {
  if (!plain(value)) return false;
  const keys = Reflect.ownKeys(value);
  return keys.length === 3 && ["source_id", "stream", "record_id"].every(key =>
    Object.hasOwn(value, key) && typeof value[key] === "string" && value[key].trim().length > 0);
}

function container(value: unknown): value is Record<string, unknown> | unknown[] {
  return Array.isArray(value) || plain(value);
}

export function collectResourceRefs(data: unknown): StoredResourceRef[] {
  const found: StoredResourceRef[] = [];
  const stack = [data];
  while (stack.length > 0) {
    const value = stack.pop();
    if (isStoredResourceRef(value)) {
      found.push(value);
    } else if (container(value)) {
      const children = Object.values(value);
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
  }
  return found;
}

type Replacement = StoredResourceRef & { instance_id: string } |
  { source_id: string; stream: string; redacted: true };

function redacted(ref: StoredResourceRef): Replacement {
  return { source_id: ref.source_id, stream: ref.stream, redacted: true };
}

interface Candidate {
  ref: StoredResourceRef;
  handle: string;
  rule: RefTargetRule;
  replacement: Map<StoredResourceRef, Replacement>;
}
interface Group {
  keys: Set<string>;
  candidates: Candidate[];
}

/** A stored record is JSON. Copy containers iteratively, never traversing a reference as a container. */
function replaceRefs(data: unknown, replacement: Map<StoredResourceRef, Replacement>): unknown {
  if (replacement.size === 0) return data;
  const clone = (value: unknown): unknown => {
    if (isStoredResourceRef(value)) return replacement.get(value) ?? redacted(value);
    return Array.isArray(value) ? [] : plain(value) ? {} : value;
  };
  const result = clone(data);
  const stack: Array<[unknown, unknown]> = [[data, result]];
  while (stack.length > 0) {
    const [value, output] = stack.pop()!;
    if (!container(value) || !container(output) || isStoredResourceRef(value)) continue;
    for (const [key, child] of Object.entries(value)) {
      const next = clone(child);
      Object.defineProperty(output, key, { value: next, enumerable: true, configurable: true, writable: true });
      if (container(child) && !isStoredResourceRef(child)) stack.push([child, next]);
    }
  }
  return result;
}

/**
 * Resolve only from a caller-provided, already authenticated scope and live-row lookup.
 * This helper never grants access, authenticates a caller, or touches server state.
 */
export async function resolveResourceRefs(
  rows: readonly ReferringRow[], scope: ResourceRefScope, lookup: RefLookup
): Promise<unknown[]> {
  const replacements = rows.map(() => new Map<StoredResourceRef, Replacement>());
  const groups = new Map<string, Map<string, Group>>();
  for (const [index, row] of rows.entries()) {
    const replacement = replacements[index]!;
    for (const ref of collectResourceRefs(row.data)) {
      replacement.set(ref, redacted(ref));
      if (ref.source_id !== scope.sourceId || row.handle === null || row.handle.length === 0) continue;
      const rule = scope.targetFor(ref.stream, row.storedInstanceId);
      if (!rule || rule.keyReadable !== true ||
        (rule.resources !== null && !rule.resources.includes(ref.record_id))) continue;
      let streams = groups.get(row.storedInstanceId);
      if (!streams) groups.set(row.storedInstanceId, streams = new Map());
      let group = streams.get(ref.stream);
      if (!group) streams.set(ref.stream, group = { keys: new Set(), candidates: [] });
      group.keys.add(ref.record_id);
      group.candidates.push({ ref, handle: row.handle, rule, replacement });
    }
  }
  for (const [instance, streams] of groups) {
    for (const [stream, group] of streams) {
      const live = await lookup(instance, stream, [...group.keys]);
      for (const { ref, handle, rule, replacement } of group.candidates) {
        if (live.has(ref.record_id) && rule.accepts(live.get(ref.record_id)) === true) {
          replacement.set(ref, { ...ref, instance_id: handle });
        }
      }
    }
  }
  return rows.map((row, index) => replaceRefs(row.data, replacements[index]!));
}
