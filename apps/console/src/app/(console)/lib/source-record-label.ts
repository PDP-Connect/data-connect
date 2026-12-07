// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { humanizeFieldLabel, type StreamManifestEntry, streamDisplayLabel } from "@pdpp/display";
/** Owner record lists exclude the connector's copy bookkeeping. */
const BOOKKEEPING_KINDS = new Set(["backup_inventory", "cache_inventory", "coverage_diagnostics", "config_inventory", "context_mode", "session_index"]);
export function isOwnerRecordKind(name: string, connectorId: string): boolean;
export function isOwnerRecordKind(name: string): boolean;
export function isOwnerRecordKind(name: string, connectorId?: string): boolean {
  return !BOOKKEEPING_KINDS.has(name) && !(connectorId === "claude-code" && ["attachments","usage","file_history","debug_artifacts","downloads","logs"].includes(name)) && !(connectorId === "codex" && ["history","memories"].includes(name));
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

/** A word that is entirely capitals: an acronym, and never lowered. */
const ALL_CAPS_WORD = /^(?:\p{Lu}|\d){2,}$/u;

/**
 * A kind label as it reads after a number mid-sentence: "Your USAA transactions" -> "USAA transactions",
 * "The text of your emails" -> "the text of your emails", "Posts you liked on X" -> "posts you liked on X".
 * A leading "Your" is dropped. A first word that is one of the service's own name words or one of the
 * connector brand names (`brands`, the display names of every connector) keeps the heading's spelling, and
 * an all-caps acronym keeps its caps; another plain capitalized first word is lowered; the rest keeps its
 * case. The one casing rule for a kind in a sentence.
 */
export function midSentenceKind(label: string | null, source?: { displayName: string }, brands?: readonly string[]): string | null {
  const noun = label?.trim().replace(/^your\s+/i, "");
  if (!noun) return null;
  const [first = "", ...rest] = noun.split(" ");
  const names = [...(source?.displayName ?? "").split(/\s+/u), ...(brands ?? []).flatMap((brand) => brand.split(/\s+/u))];
  const own = names.find((word) => word.length > 0 && word.toLowerCase() === first.toLowerCase());
  const word = own ?? (ALL_CAPS_WORD.test(first) || !/^\p{Lu}\p{Ll}*$/u.test(first) ? first : first.toLowerCase());
  return [word, ...rest].join(" ");
}

/**
 * The same name inside a sentence ("Not copied: your Steam friends."): "your" when the label has it, the
 * rest cased by `midSentenceKind`. A label with no "your" ("The text of your emails") reads whole.
 */
export function sourceRecordLabelInSentence(name: string, streams: readonly StreamManifestEntry[] = [], source?: { displayName: string }, brands?: readonly string[]): string {
  const label = sourceRecordLabel(name, streams);
  const kind = midSentenceKind(label, source, brands) ?? label;
  return /^your\s/i.test(label) ? `your ${kind}` : kind;
}
