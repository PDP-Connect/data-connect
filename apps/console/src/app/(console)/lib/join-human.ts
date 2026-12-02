// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Join names without dropping any of them: "A", "A and B", "A, B, and C". */
export function joinHuman(parts: readonly string[]): string {
  const list = parts.filter(Boolean);
  if (list.length <= 1) return list[0] ?? "";
  if (list.length === 2) return `${list[0]} and ${list[1]}`;
  return `${list.slice(0, -1).join(", ")}, and ${list.at(-1)}`;
}
