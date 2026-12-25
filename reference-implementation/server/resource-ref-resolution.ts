// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { encodeKey } from "./record-key.ts";

export interface StoredResourceRef {
  source_id: string;
  stream: string;
  /** The parts in order for a target whose key has several (Core "Compound key encoding"). */
  record_id: string | readonly string[];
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
  /** Serve a reference in a wrong form redacted, as an app must get it. The owner sees it as it is stored. */
  redactMisshapen?: boolean;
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

function filled(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

export function isStoredResourceRef(value: unknown): value is StoredResourceRef {
  if (!plain(value) || Reflect.ownKeys(value).length !== 3) return false;
  const { record_id: id } = value;
  return filled(value.source_id) && filled(value.stream) &&
    (Array.isArray(id) ? id.length > 0 && id.every(filled) : filled(id));
}

/**
 * A value that names a record with all three members of a reference, but not in the one valid form: an extra member, or
 * a member that is empty or of another type. It points at a record all the same, and nothing can say whether an app may
 * read that record.
 */
export function isMisshapenResourceRef(value: unknown): value is Record<keyof StoredResourceRef, unknown> {
  return plain(value) && !isStoredResourceRef(value) &&
    ["source_id", "stream", "record_id"].every(key => Object.hasOwn(value, key));
}

/** Whether the data holds a misshapen reference. The data itself is a record, whatever its fields are called. */
export function holdsMisshapenRef(data: unknown): boolean {
  const stack = container(data) ? Object.values(data) : [];
  while (stack.length > 0) {
    const value = stack.pop();
    if (isMisshapenResourceRef(value)) return true;
    if (container(value)) for (const child of Object.values(value)) stack.push(child);
  }
  return false;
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

/** A member that is not a string says nothing an app may see, so it is served empty. */
function redacted(ref: Record<keyof StoredResourceRef, unknown>): Replacement {
  const text = (value: unknown) => typeof value === "string" ? value : "";
  return { source_id: text(ref.source_id), stream: text(ref.stream), redacted: true };
}

interface Candidate {
  ref: StoredResourceRef;
  /** The target's key as it is stored. */
  key: string;
  handle: string;
  rule: RefTargetRule;
  replacement: Map<StoredResourceRef, Replacement>;
}
interface Group {
  keys: Set<string>;
  candidates: Candidate[];
}

/** A stored record is JSON. Copy containers iteratively, never traversing a reference as a container. */
function replaceRefs(
  data: unknown, replacement: Map<StoredResourceRef, Replacement>, redactMisshapen: boolean
): unknown {
  if (replacement.size === 0 && !(redactMisshapen && holdsMisshapenRef(data))) return data;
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
      const misshapen = redactMisshapen && isMisshapenResourceRef(child);
      const next = misshapen ? redacted(child) : clone(child);
      Object.defineProperty(output, key, { value: next, enumerable: true, configurable: true, writable: true });
      if (container(child) && !misshapen && !isStoredResourceRef(child)) stack.push([child, next]);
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
      const key = encodeKey(ref.record_id);
      if (!rule || rule.keyReadable !== true ||
        (rule.resources !== null && !rule.resources.includes(key))) continue;
      let streams = groups.get(row.storedInstanceId);
      if (!streams) groups.set(row.storedInstanceId, streams = new Map());
      let group = streams.get(ref.stream);
      if (!group) streams.set(ref.stream, group = { keys: new Set(), candidates: [] });
      group.keys.add(key);
      group.candidates.push({ ref, key, handle: row.handle, rule, replacement });
    }
  }
  for (const [instance, streams] of groups) {
    for (const [stream, group] of streams) {
      const live = await lookup(instance, stream, [...group.keys]);
      for (const { ref, key, handle, rule, replacement } of group.candidates) {
        if (live.has(key) && rule.accepts(live.get(key)) === true) {
          replacement.set(ref, { ...ref, instance_id: handle });
        }
      }
    }
  }
  return rows.map((row, index) => replaceRefs(row.data, replacements[index]!, scope.redactMisshapen === true));
}
