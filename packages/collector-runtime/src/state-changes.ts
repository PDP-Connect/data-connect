// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { isDeepStrictEqual } from "node:util";

type State = Readonly<Record<string, unknown>>;
type MutableState = Record<string, unknown>;
export type StateOperation =
  | { readonly op: "add" | "replace"; readonly path: string; readonly value: unknown }
  | { readonly op: "remove"; readonly path: string };

/** The server lists this in `protocol_capabilities` when it takes a state as the changes to it. */
export const STATE_CHANGES_CAPABILITY = "STATE_CHANGES";

/** One message of a state change. The server applies the operations when it holds all `parts` of one `id`. */
export interface StateChangesPart {
  readonly base_version: string;
  readonly id: string;
  readonly operations: readonly StateOperation[];
  /** Counts from 1. */
  readonly part: number;
  readonly parts: number;
}

export class StateOperationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StateOperationError";
  }
}

const MAX_DEPTH = 3;
const INVALID_ESCAPE = /~(?:[^01]|$)/u;
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

function isPlainObject(value: unknown): value is MutableState {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const escapeSegment = (key: string): string => key.replaceAll("~", "~0").replaceAll("/", "~1");
const appendPath = (path: string, key: string): string => `${path}/${escapeSegment(key)}`;

function validateSegment(segment: string, index: number): void {
  if (FORBIDDEN_SEGMENTS.has(segment) || (index === 0 && segment.startsWith("$"))) {
    throw new StateOperationError("Forbidden state path segment");
  }
}

function parsePointer(path: unknown): string[] {
  if (typeof path !== "string" || !path.startsWith("/")) {
    throw new StateOperationError("State path must be a non-root JSON pointer");
  }
  const encoded = path.slice(1).split("/");
  if (encoded.length > MAX_DEPTH) {
    throw new StateOperationError("State path exceeds three segments");
  }
  return encoded.map((segment, index) => {
    if (INVALID_ESCAPE.test(segment)) {
      throw new StateOperationError("Malformed state path escape");
    }
    const key = segment.replaceAll("~1", "/").replaceAll("~0", "~");
    validateSegment(key, index);
    return key;
  });
}

function compareField(before: unknown, after: unknown, path: string, depth: number, ops: StateOperation[]): void {
  if (depth < MAX_DEPTH && isPlainObject(before) && isPlainObject(after)) {
    compareObject(before, after, path, depth, ops);
  } else if (!isDeepStrictEqual(before, after)) {
    // Only an addition can be sent in pieces, and it replaces what stands there.
    ops.push({ op: depth < MAX_DEPTH && isPlainObject(after) ? "add" : "replace", path, value: after });
  }
}

function compareObject(before: State, after: State, path: string, depth: number, ops: StateOperation[]): void {
  for (const key of Object.keys(before)) {
    if (!Object.hasOwn(after, key)) {
      ops.push({ op: "remove", path: appendPath(path, key) });
    }
  }
  for (const [key, value] of Object.entries(after)) {
    const nextPath = appendPath(path, key);
    if (Object.hasOwn(before, key)) {
      compareField(before[key], value, nextPath, depth + 1, ops);
    } else {
      ops.push({ op: "add", path: nextPath, value });
    }
  }
}

/** Missing streams are not changes. Missing fields in present streams are. */
export function stateDifference(before: State, after: State): readonly StateOperation[] {
  const ops: StateOperation[] = [];
  for (const [stream, value] of Object.entries(after)) {
    const path = appendPath("", stream);
    if (Object.hasOwn(before, stream)) {
      compareField(before[stream], value, path, 1, ops);
    } else {
      ops.push({ op: "add", path, value });
    }
  }
  return ops;
}

interface SizedOperation {
  readonly bytes: number;
  readonly operation: StateOperation;
}

function operationBytes(operation: StateOperation): number {
  return Buffer.byteLength(JSON.stringify(operation), "utf8");
}

/** Split an oversized object addition into a parent addition followed by
 * ordered child additions, without ever expanding a path beyond depth three.
 * A value that cannot be split remains a single operation.
 */
function* expandedOperations(operation: StateOperation, maxBytes: number): Generator<SizedOperation> {
  const bytes = operationBytes(operation);
  if (bytes + 2 <= maxBytes || operation.op !== "add" || !isPlainObject(operation.value)) {
    yield { operation, bytes };
    return;
  }
  const segments = parsePointer(operation.path);
  const entries = Object.entries(operation.value);
  if (segments.length >= MAX_DEPTH || entries.length === 0) {
    yield { operation, bytes };
    return;
  }
  const parent: StateOperation = { op: "add", path: operation.path, value: {} };
  yield { operation: parent, bytes: operationBytes(parent) };
  for (const [key, value] of entries) {
    validateSegment(key, segments.length);
    yield* expandedOperations({ op: "add", path: appendPath(operation.path, key), value }, maxBytes);
  }
}

/** Account once for each serialized operation, plus array brackets and commas. */
export function packStateOperations(
  ops: readonly StateOperation[],
  maxBytes: number
): readonly (readonly StateOperation[])[] {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError("maxBytes must be a positive safe integer");
  }
  const parts: StateOperation[][] = [];
  let part: StateOperation[] = [];
  let bytes = 2;
  for (const op of ops) {
    for (const sized of expandedOperations(op, maxBytes)) {
      const needed = sized.bytes + (part.length ? 1 : 0);
      if (part.length > 0 && bytes + needed > maxBytes) {
        parts.push(part);
        part = [];
        bytes = 2;
      }
      bytes += sized.bytes + (part.length ? 1 : 0);
      part.push(sized.operation);
    }
  }
  if (part.length > 0) {
    parts.push(part);
  }
  return parts;
}

function cloneObject(value: State): MutableState {
  return Object.getPrototypeOf(value) === null
    ? Object.assign(Object.create(null) as MutableState, value)
    : { ...value };
}

/** Copy each traversed branch once, so neither input nor added values are
 * changed, even if a later operation refuses the entire application.
 */
function ownedParent(state: MutableState, keys: readonly string[], owned: WeakSet<MutableState>): MutableState {
  let parent = state;
  for (const key of keys.slice(0, -1)) {
    const child = parent[key];
    if (!(Object.hasOwn(parent, key) && isPlainObject(child))) {
      throw new StateOperationError("State path parent is missing or not a plain object");
    }
    if (owned.has(child)) {
      parent = child;
    } else {
      const copy = cloneObject(child);
      parent[key] = copy;
      owned.add(copy);
      parent = copy;
    }
  }
  return parent;
}

/** Refuses what is wrong with an operation whatever state it applies to, and returns its path. */
function checkedPath(operation: StateOperation): string[] {
  if (!(isPlainObject(operation) && ["add", "replace", "remove"].includes(operation.op))) {
    throw new StateOperationError("Unknown state operation");
  }
  const keys = parsePointer(operation.path);
  if (operation.op !== "remove" && !Object.hasOwn(operation, "value")) {
    throw new StateOperationError("Missing state operation value");
  }
  return keys;
}

export function assertStateOperations(ops: readonly StateOperation[]): void {
  for (const operation of ops) {
    checkedPath(operation);
  }
}

const hasForbiddenKey = (value: unknown): boolean =>
  isPlainObject(value) && Object.keys(value).some((key) => FORBIDDEN_SEGMENTS.has(key));

/** Whether every change between these values of a stream has a path that {@link applyStateOperations} accepts. */
export function canSendAsOperations(stream: string, ...values: readonly unknown[]): boolean {
  if (stream.startsWith("$") || FORBIDDEN_SEGMENTS.has(stream)) {
    return false;
  }
  return !values.some(
    (value) => hasForbiddenKey(value) || (isPlainObject(value) && Object.values(value).some(hasForbiddenKey))
  );
}

function applyOne(state: MutableState, operation: StateOperation, owned: WeakSet<MutableState>): void {
  const keys = checkedPath(operation);
  const parent = ownedParent(state, keys, owned);
  const key = keys.at(-1);
  if (key === undefined) {
    throw new StateOperationError("Missing state key");
  }
  if (operation.op !== "add" && !Object.hasOwn(parent, key)) {
    throw new StateOperationError("State path key is missing");
  }
  if (operation.op === "remove") {
    delete parent[key];
    return;
  }
  parent[key] = operation.value;
}

export function applyStateOperations(before: State, ops: readonly StateOperation[]): MutableState {
  if (!isPlainObject(before)) {
    throw new StateOperationError("State root is not a plain object");
  }
  const state = cloneObject(before);
  const owned = new WeakSet<MutableState>([state]);
  for (const operation of ops) {
    applyOne(state, operation, owned);
  }
  return state;
}
