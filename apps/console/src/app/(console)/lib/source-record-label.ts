// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { humanizeFieldLabel, type StreamManifestEntry, streamDisplayLabel } from "@pdpp/display";
/** Optional manifest policy: missing declarations leave a kind visible. */
export type OwnerStreamDeclaration = StreamManifestEntry & { coverage_policy?: string };

export function isInventoryOnlyStream(stream: { readonly coverage_policy?: string } | undefined): boolean {
  return stream?.coverage_policy === "inventory_only";
}

export function isOwnerRecordKind(name: string, streams: readonly OwnerStreamDeclaration[] | undefined): boolean {
  return !isInventoryOnlyStream(streams?.find(stream => stream.name === name));
}

/**
 * What the approval picker offered before declarations, kept as it was. The manifests of three of these lists do
 * not say they are inventory only, so declarations cannot yet say what this says. Offering more is a change to what
 * an owner can allow, not a wording change: delete this, the picker's use of it and
 * `scan-allowlists/connector-names/lib.txt` together, when every list here is declared.
 */
const PICKER_BOOKKEEPING_KINDS = new Set(["backup_inventory", "cache_inventory", "coverage_diagnostics", "config_inventory", "context_mode", "session_index"]);
export function isPickerOfferedKind(name: string, connectorId: string): boolean {
  return !PICKER_BOOKKEEPING_KINDS.has(name) && !(connectorId === "claude-code" && ["attachments","usage","file_history","debug_artifacts","downloads","logs"].includes(name)) && !(connectorId === "codex" && ["history","memories"].includes(name));
}

export function sourceRecordLabel(name: string, streams: readonly StreamManifestEntry[] = []): string {
  const entry = streams.find((stream) => stream.name === name);
  const declared = entry ? streamDisplayLabel(name, entry) : null;
  return declared && declared !== name ? declared : humanizeFieldLabel(name);
}

/** "messages" -> "message". Null when the plain word has no safe singular here. */
export function singularNoun(plural: string): string | null {
  if (/ies$/i.test(plural)) return plural.replace(/ies$/i, "y");
  if (/[^s]s$/i.test(plural)) return plural.slice(0, -1);
  return null;
}

/**
 * A kind label as it reads after a number mid-sentence: "Your USAA transactions" -> "USAA transactions",
 * "The text of your emails" -> "the text of your emails", "Posts you liked on X" -> "posts you liked on X".
 * A first word that is one of the service's own name words keeps the heading's spelling; another plain
 * capitalized first word is lowered; the rest keeps its case. The one casing rule for a kind in a sentence.
 */
export function midSentenceKind(label: string | null, source?: { displayName: string }): string | null {
  const noun = label?.trim().replace(/^your\s+/i, "");
  if (!noun) return null;
  const [first = "", ...rest] = noun.split(" ");
  const own = source?.displayName.split(/\s+/u).find((word) => word.toLowerCase() === first.toLowerCase());
  const word = own ?? (/^\p{Lu}\p{Ll}*$/u.test(first) ? first.toLowerCase() : first);
  return [word, ...rest].join(" ");
}

/**
 * The same name inside a sentence ("Not copied: your Steam friends."): "your" when the label has it, the
 * rest cased by `midSentenceKind`. A label with no "your" ("The text of your emails") reads whole.
 */
export function sourceRecordLabelInSentence(name: string, streams: readonly StreamManifestEntry[] = [], source?: { displayName: string }): string {
  const label = sourceRecordLabel(name, streams);
  const kind = midSentenceKind(label, source) ?? label;
  return /^your\s/i.test(label) ? `your ${kind}` : kind;
}
