// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export function normalizeInteractionPrompt(message: string, fallback: string, singleLine = false): string {
  const text = message.replace(/\r\n?/g, "\n").trim();
  return (singleLine ? text.replace(/\s+/g, " ") : text.replace(/[ \t]+/g, " ")) || fallback;
}
