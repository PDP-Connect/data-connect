// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Stream display label resolution — unified boundary for preferring
 * manifest-declared human labels over protocol stream identifiers.
 *
 * All protocol streams use stable, machine-readable identifiers.
 * The manifest's display.label is the owner-facing presentation.
 * Surfaces always prefer display.label when available, fall back
 * honestly to stream name when absent.
 */

export interface StreamManifestEntry {
  display?: {
    detail?: string;
    label?: string;
  };
  name: string;
  /** What one record of the stream is called, beside `display`. */
  singular_label?: string;
  [k: string]: unknown;
}

export function streamDisplayLabel(streamName: string, streamDecl: StreamManifestEntry | undefined): string {
  return streamDecl?.display?.label ?? streamName;
}

/** A manifest-authored record noun, or the declared kind label with only its last word adjusted. */
export function streamSingularLabel(streamDecl: StreamManifestEntry | undefined): string | undefined {
  const display = streamDecl?.display;
  const singular = typeof streamDecl?.singular_label === "string" ? streamDecl.singular_label.trim() : "";
  if (singular) {
    return singular;
  }
  const label = typeof display?.label === "string" ? display.label.trim() : "";
  if (!label) {
    return undefined;
  }
  return label.replace(/\S+$/u, (word) => {
    if (/(?:ss|us)$/iu.test(word)) return word;
    if (/ies$/iu.test(word)) return word.slice(0, -3) + (word.endsWith("IES") ? "Y" : "y");
    if (/sses$/iu.test(word)) return word.slice(0, -2);
    if (/ses$/iu.test(word)) return word.slice(0, -1);
    if (/(?:xes|ches|shes)$/iu.test(word)) return word.slice(0, -2);
    return /s$/iu.test(word) ? word.slice(0, -1) : word;
  });
}

export function streamDisplayDetail(streamDecl: StreamManifestEntry | undefined): string | undefined {
  return streamDecl?.display?.detail;
}
