// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { pairwiseOwnerReadMap, type PairwiseReadToken } from "./pairwise-rs-identity.ts";

/** Owner control information is still useful when an older AS supplies no read handles. */
export function ownerConnectionReadHandles(token: PairwiseReadToken | null | undefined): ReadonlyMap<string, string> {
  if (token?.pdpp_instance_bindings === undefined) {
    return new Map();
  }
  return pairwiseOwnerReadMap(token).byInternalId;
}

/** Map only entries already selected by the owner-scope freshness reader. Match record-list handle fallback. */
export function projectOwnerFreshnessHandles(
  freshness: unknown,
  handles: ReadonlyMap<string, string>
): unknown {
  if (!Array.isArray(freshness)) return freshness;
  return freshness.map((entry: unknown) => {
    if (!isRow(entry) || typeof entry.instance_id !== "string") return entry;
    const handle = handles.get(entry.instance_id);
    return handle ? { ...entry, instance_id: handle } : entry;
  });
}

/**
 * Give each owner list row the handle that introspection names for its connection. The rows already passed the read
 * checks. A connection without a handle (ended, or from a connector that declares no source) keeps its stored id: the
 * owner still reads those records. The stored `connection_id` and the record data never change.
 */
export function projectOwnerListHandles(
  body: Record<string, unknown>,
  token: PairwiseReadToken
): Record<string, unknown> {
  if (!Array.isArray(body.data)) {
    return body;
  }
  const handles = ownerConnectionReadHandles(token);
  if (handles.size === 0) {
    return body;
  }
  // An expansion joins records of the parent's connection only, so a child without its own id has the parent's.
  const project = (value: unknown, parentId?: string): unknown => {
    if (!isRow(value)) {
      return value;
    }
    const own = value.connection_id ?? value.connector_instance_id ?? value.instance_id;
    const storedId = typeof own === "string" ? own : parentId;
    const handle = storedId === undefined ? undefined : handles.get(storedId);
    const projectRelation = (relation: unknown): unknown => {
      if (Array.isArray(relation)) {
        return relation.map((child) => project(child, storedId));
      }
      return isRow(relation) && Array.isArray(relation.data)
        ? { ...relation, data: relation.data.map((child) => project(child, storedId)) }
        : project(relation, storedId);
    };
    return {
      ...value,
      ...(handle && value.object === "record" ? { instance_id: handle } : {}),
      ...(isRow(value.expanded) ? { expanded: mapValues(value.expanded, projectRelation) } : {}),
    };
  };
  return {
    ...body,
    data: body.data.map((row) => project(row)),
    ...(Object.hasOwn(body, "freshness") ? { freshness: projectOwnerFreshnessHandles(body.freshness, handles) } : {}),
  };
}

function isRow(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function mapValues(row: Record<string, unknown>, change: (value: unknown) => unknown): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).map(([name, value]) => [name, change(value)]));
}
