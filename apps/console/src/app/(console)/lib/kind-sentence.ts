// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { StreamManifestEntry } from "@pdpp/display";
import { findManifestForConnectorId } from "../sources/lib/relationships.ts";

/**
 * What a kind's declared name says when a record has no title of its own: the declared name
 * ("Your GitHub profile") followed by what happened. A plural name ("Your balances") takes "were".
 * An undeclared name is never made into a sentence.
 */
export function kindSentence(declaredLabel: string | undefined): string | null {
  const label = declaredLabel?.trim();
  if (!label) return null;
  const last = label.split(/\s+/).at(-1)?.toLowerCase() ?? "";
  const plural = last.endsWith("s") && !/(ss|us|is)$/.test(last);
  return `${label} ${plural ? "were" : "was"} updated`;
}

export const kindSentenceKey = (connectorId: string, stream: string): string => JSON.stringify([connectorId, stream]);

/** The sentence for each kind the records on a page belong to, from the kinds' declared names. */
export function kindSentencesFor(
  manifests: readonly { streams?: readonly StreamManifestEntry[] | undefined }[],
  entries: readonly { connectorId: string; stream: string }[],
): Map<string, string> {
  const result = new Map<string, string>();
  for (const { connectorId, stream } of entries) {
    const key = kindSentenceKey(connectorId, stream);
    if (result.has(key)) continue;
    const manifest = findManifestForConnectorId(manifests as never[], connectorId) as { streams?: readonly StreamManifestEntry[] } | undefined;
    const sentence = kindSentence(manifest?.streams?.find((decl) => decl.name === stream)?.display?.label);
    if (sentence) result.set(key, sentence);
  }
  return result;
}
