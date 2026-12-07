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
 * "The text of your emails" -> "text of your emails", "Posts you liked on X" -> "posts you liked on X".
 * A leading "Your" or "The" is dropped. A first word that is one of the service's own name words keeps the
 * heading's spelling. So does a whole brand name at the start of the label (`brands`, the display names of
 * every connector: "Amazon account", "Whole Foods orders"), and a word that opens two or more connector
 * names ("Google", "Apple") — a proper noun on its own. A common word that merely appears inside some
 * connector's name ("Messages" in "Google Messages") does not keep its case. An all-caps acronym keeps its
 * caps; another plain capitalized first word is lowered; the rest keeps its case. The one casing rule for a
 * kind in a sentence.
 */
export function midSentenceKind(label: string | null, source?: { displayName: string }, brands?: readonly string[]): string | null {
  const noun = label?.trim().replace(/^(?:your|the)\s+/i, "");
  if (!noun) return null;
  const words = noun.split(" ");
  const [first = "", ...rest] = words;
  const serviceWords = (source?.displayName ?? "").split(/\s+/u).filter((word) => word.length > 0);
  const own = serviceWords.find((word) => word.toLowerCase() === first.toLowerCase());
  if (own) return [own, ...rest].join(" ");
  const names = (brands ?? [])
    .map((brand) => brand.trim().split(/\s+/u))
    .filter((name) => name.length > 0);
  const lower = first.toLowerCase();
  const wholeBrandAtStart = names.some((name) => name.length <= words.length && name.every((word, index) => word.toLowerCase() === words[index]?.toLowerCase()));
  const brandFamilyWord = names.filter((name) => name[0]?.toLowerCase() === lower).length >= 2;
  const word = wholeBrandAtStart || brandFamilyWord || ALL_CAPS_WORD.test(first) || !/^\p{Lu}\p{Ll}*$/u.test(first) ? first : first.toLowerCase();
  return [word, ...rest].join(" ");
}

/**
 * The same name inside a sentence ("Not copied: your Steam friends."): "your" or "the" when the label
 * opens with one, the rest cased by `midSentenceKind`. A label with neither ("Posts you liked on X") reads
 * as `midSentenceKind` cased it.
 */
export function sourceRecordLabelInSentence(name: string, streams: readonly StreamManifestEntry[] = [], source?: { displayName: string }, brands?: readonly string[]): string {
  const label = sourceRecordLabel(name, streams);
  const kind = midSentenceKind(label, source, brands) ?? label;
  if (/^your\s/i.test(label)) return `your ${kind}`;
  if (/^the\s/i.test(label)) return `the ${kind}`;
  return kind;
}
