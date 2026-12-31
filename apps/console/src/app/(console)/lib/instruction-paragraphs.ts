// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** A connector's instruction as paragraphs: at its own line breaks, or by sentence when it has none. */
export function instructionParagraphs(text: string | undefined | null): string[] {
  const words = text?.trim() ?? "";
  const parts = words.includes("\n") ? words.split("\n") : words.split(/(?<=[.!?])\s+(?=[\p{Lu}\p{N}])/u);
  return parts.map((part) => part.trim()).filter(Boolean);
}
