// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { countWords } from "@pdpp/display/plain-words";
import { DEFAULT_LANGUAGE } from "../history/day-cut.ts";

/** "1 record" / "2 records" / "1,204 records": the one count format, never a bare number. */
export function recordCountLabel(count: number): string {
  return countWords(count, { one: "record", other: "records" }, DEFAULT_LANGUAGE);
}
