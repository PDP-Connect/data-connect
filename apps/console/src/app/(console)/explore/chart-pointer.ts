// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export function chartPointerIndex(x: number, left: number, width: number, count: number): number {
  if (width <= 0 || count <= 0) return 0;
  return Math.max(0, Math.min(count - 1, Math.floor(((x - left) / width) * count)));
}
