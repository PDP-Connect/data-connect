// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { joinList } from "@pdpp/display/plain-words";
import { DEFAULT_LANGUAGE } from "../history/day-cut.ts";

/** Join names without dropping any of them: "A", "A and B", "A, B, and C". */
export function joinHuman(parts: readonly string[]): string {
  return joinList(parts, DEFAULT_LANGUAGE);
}
