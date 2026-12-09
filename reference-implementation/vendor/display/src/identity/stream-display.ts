// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { humanizeFieldLabel } from "../record/field-label.ts";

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
    singular_label?: string;
  };
  name: string;
  [k: string]: unknown;
}

export function streamDisplayLabel(streamName: string, streamDecl: StreamManifestEntry | undefined): string;
export function streamDisplayLabel(
  streamName: string,
  streamDecl: StreamManifestEntry | undefined,
  voice: "person",
): string | undefined;
export function streamDisplayLabel(
  streamName: string,
  streamDecl: StreamManifestEntry | undefined,
  voice?: "person",
): string | undefined {
  const label = streamDecl?.display?.label;
  if (voice === "person") {
    const prefix = "Your ";
    return label?.startsWith(prefix) && label.length > prefix.length ? label.slice(prefix.length) : undefined;
  }
  return label ?? streamName;
}

export function streamDisplayDetail(streamDecl: StreamManifestEntry | undefined): string | undefined {
  return streamDecl?.display?.detail;
}

/** Name one record from the stream's authored singular, legacy summary, or kind label. */
export function streamSingularLabel(
  streamName: string,
  streamDecl?: Pick<StreamManifestEntry, "display">,
  summary?: { stream?: string; singular?: string },
): string {
  const display = streamDecl?.display;
  const singular = typeof display?.singular_label === "string" ? display.singular_label.trim() : "";
  if (singular) return singular;
  if (summary?.stream === streamName && summary.singular?.trim()) return humanizeFieldLabel(summary.singular);

  const declared = typeof display?.label === "string" ? display.label.trim() : "";
  const label = declared && declared !== streamName ? declared : humanizeFieldLabel(streamName);
  return label.replace(/\S+$/u, (word) => {
    if (/(?:ss|us)$/iu.test(word)) return word;
    if (/ies$/iu.test(word)) return word.slice(0, -3) + (word.endsWith("IES") ? "Y" : "y");
    if (/sses$/iu.test(word)) return word.slice(0, -2);
    if (/ses$/iu.test(word)) return word.slice(0, -1);
    return word.length > 1 && /s$/iu.test(word) ? word.slice(0, -1) : word;
  });
}
