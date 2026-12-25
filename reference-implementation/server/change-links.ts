// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Links in a `changes_since` session (PDPP Core §4 "Cross-stream references").
 *
 * A read serves a `resource_ref` resolved or redacted, by whether the caller may read its target at that moment. So a
 * record can look different to a client although nobody changed it: its target was deleted, restored, stored for the
 * first time, or moved in or out of the grant's time limit. The next session returns such a record again.
 *
 * A session notes the head version of every stream its links may point into when it opens. The next one asks which
 * records of those streams changed between readable and unreadable since then, and returns each record that names one.
 * Only a stream whose schema declares the reference object is followed. This module does no I/O.
 */

import { parseFilterRecordJson } from "./client-request-filters.ts";
import { passesTimeConstraint, requireTimeConstraint } from "./record-filters.ts";
import { encodeKey } from "./record-key.ts";
import type { ChangesStart } from "./records-change-session.ts";
import { collectResourceRefs } from "./resource-ref-resolution.ts";

/** A stream the links of the stream being read may point into, with what this caller may read of it. */
export interface LinkTarget {
  readonly name: string;
  readonly resources: ReadonlySet<string> | null;
  readonly timeConstraint: ReturnType<typeof requireTimeConstraint>;
}

/** One version of a target record: those after the noted head, and the one in force at it. */
export interface TargetVersion {
  readonly deleted: boolean;
  /** Read only for a target with a time limit. */
  readonly json: string | null;
  readonly key: string;
  readonly version: number;
}

export interface StreamCounter {
  readonly floor: number;
  readonly head: number;
}

/** Target records that changed, or records to send again, that one session follows before it asks for a full sync. */
export const LINK_LIMIT = 50_000;

const REFERENCE_MEMBERS = ["source_id", "stream", "record_id"];

interface LinkStream {
  name?: string | undefined;
  primary_key?: unknown;
  schema?: unknown;
}

interface LinkGrantStream {
  fields?: unknown;
  instance_ids?: string[];
  name: string;
  resources?: unknown;
  time_constraint?: unknown;
}

function declaresReference(schema: unknown): boolean {
  const seen = new Set<object>();
  const stack = [schema];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === null || typeof node !== "object" || seen.has(node)) {
      continue;
    }
    seen.add(node);
    if (Array.isArray(node)) {
      stack.push(...node);
      continue;
    }
    const { additionalProperties, allOf, anyOf, items, oneOf, prefixItems, properties } = node as Record<string, unknown>;
    if (properties !== null && typeof properties === "object") {
      if (REFERENCE_MEMBERS.every((member) => Object.hasOwn(properties, member))) {
        return true;
      }
      stack.push(...Object.values(properties));
    }
    stack.push(additionalProperties, allOf, anyOf, items, oneOf, prefixItems);
  }
  return false;
}

/**
 * The streams this caller may read in `connectorInstanceId` that links of `stream` may point into, or null when the
 * stream declares no link. A stream outside the grant is left out: a client must not learn that something in it changed.
 */
export function linkTargets(
  stream: LinkStream | null,
  declared: readonly LinkStream[],
  granted: readonly LinkGrantStream[],
  connectorInstanceId: string
): LinkTarget[] | null {
  if (!(stream && declaresReference(stream.schema))) {
    return null;
  }
  return granted.flatMap((entry) => {
    const target = declared.find(({ name }) => name === entry.name);
    // Owner grants omit `instance_ids` and `fields`.
    const reachesInstance = !Object.hasOwn(entry, "instance_ids") || entry.instance_ids?.includes(connectorInstanceId);
    const key = [target?.primary_key ?? []].flat();
    const { fields } = entry;
    if (!(target && reachesInstance && (!Array.isArray(fields) || key.every((field) => fields.includes(field))))) {
      return [];
    }
    return [
      {
        name: entry.name,
        resources: Array.isArray(entry.resources) ? new Set<string>(entry.resources) : null,
        timeConstraint: requireTimeConstraint(entry.time_constraint),
      },
    ];
  });
}

export function linksExpired(reason: string): Error & { code: string } {
  return Object.assign(new Error(`${reason}; full re-sync required`), { code: "cursor_expired" });
}

/**
 * Check where the previous session left the target streams, and return where they are now. A token from before links
 * were followed, or one whose history is gone, cannot say which links changed.
 */
export function targetHeads(
  targets: readonly LinkTarget[],
  start: ChangesStart,
  counterOf: ReadonlyMap<string, StreamCounter>
): Record<string, number> {
  return Object.fromEntries(
    targets.map(({ name }) => {
      const { floor, head } = counterOf.get(name) ?? { floor: 0, head: 0 };
      if (start.since > 0) {
        const from = start.targets && Object.hasOwn(start.targets, name) ? start.targets[name] : undefined;
        if (from === undefined) {
          throw linksExpired("changes_since cursor does not cover the records this stream links to");
        }
        if (from < floor || from > head) {
          throw linksExpired("changes_since cursor predates pruned history of a linked stream");
        }
      }
      return [name, head];
    })
  );
}

/** The records of one target stream that were readable to this caller at one time since the noted head and not at another. */
export function switchedKeys(target: LinkTarget, from: number, versions: readonly TargetVersion[]): Set<string> {
  const stored = new Set(versions.filter(({ version }) => version <= from).map(({ key }) => key));
  const readable = new Set<string>();
  // A record first stored after the noted head was unreadable at it.
  const unreadable = new Set(versions.map(({ key }) => key).filter((key) => !stored.has(key)));
  for (const { deleted, json, key } of versions) {
    const passes =
      !deleted &&
      (target.resources?.has(key) ?? true) &&
      (target.timeConstraint === null ||
        (json !== null && passesTimeConstraint(parseFilterRecordJson(json), target.timeConstraint)));
    (passes ? readable : unreadable).add(key);
  }
  return new Set([...readable].filter((key) => unreadable.has(key)));
}

/** True when a field this caller reads links to one of the switched records. */
export function linksToSwitched(
  readable: unknown,
  switched: ReadonlyMap<string, ReadonlySet<string>>
): boolean {
  return collectResourceRefs(readable).some(({ record_id, stream }) => switched.get(stream)?.has(encodeKey(record_id)));
}
