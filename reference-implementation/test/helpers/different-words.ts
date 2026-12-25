// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** A text of different words only: this is what fills the 1 MB that PostgreSQL has for the words of one text. */
export function differentWords(count: number): string {
  return Array.from({ length: count }, (_, index) => `w${index.toString(36)}q`).join(" ");
}
