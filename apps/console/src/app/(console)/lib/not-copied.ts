// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a source's connector says it never copies. A manifest has no field of its own for this: the connector's author
 * writes it as a sentence in a kind's description ("Usage limits are not included."). Those sentences are shown as they
 * are written; nothing here guesses at a limit the connector does not state.
 */

import type { StreamManifestEntry } from "@pdpp/display";
import { sourceRecordLabel } from "./source-record-label.ts";

export interface NotCopied {
  readonly kinds: readonly string[];
  readonly label: string;
  readonly sentence: string;
}

const SENTENCE_BREAK = /(?<=\.)\s+(?=\p{Lu})/u;
const SAYS_NOT_COPIED = /\b(?:is|are) not (?:included|collected|exported|copied)\b|^Does not include\b/i;

/** One row per limit: the same sentence on several kinds is said once, under all their names. */
export function notCopiedByConnector(copied: readonly string[], streams: readonly StreamManifestEntry[] | undefined): NotCopied[] {
  const bySentence = new Map<string, string[]>();
  for (const kind of copied) {
    const detail = streams?.find((stream) => stream.name === kind)?.display?.detail ?? "";
    for (const sentence of detail.split(SENTENCE_BREAK).map((part) => part.trim())) {
      if (!SAYS_NOT_COPIED.test(sentence)) continue;
      bySentence.set(sentence, [...(bySentence.get(sentence) ?? []), kind]);
    }
  }
  return [...bySentence].map(([sentence, kinds]) => ({
    kinds,
    label: kinds.map((kind) => sourceRecordLabel(kind, streams)).join(", "),
    sentence,
  }));
}
