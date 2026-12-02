// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * How text typed on the phone keyboard reaches the remote browser.
 *
 * The phone keyboard hands over text one or a few characters at a time. Each
 * character is sent as a key press. Key presses reach the remote form in the
 * order sent. A clipboard paste per character does not: the remote can read
 * the clipboard after a later character has replaced it, which drops and
 * doubles letters. Only text that has no single key (a line break, a tab)
 * falls back to one paste.
 */
export interface TypedKey {
  keysym: number;
  /** The key needs Shift held: the remote keyboard is a US layout, where capitals and these symbols are shifted. */
  shift: boolean;
}

export type TypedTextPlan = { kind: "keys"; keys: TypedKey[] } | { kind: "paste" };

const SHIFTED_ASCII_SYMBOLS = '~!@#$%^&*()_+{}|:"<>?';

const UNICODE_KEYSYM_BASE = 0x01000000;

function isPrintable(codePoint: number): boolean {
  return codePoint >= 0x20 && codePoint !== 0x7f && !(codePoint >= 0x80 && codePoint < 0xa0);
}

function keyForCodePoint(codePoint: number): TypedKey {
  const character = String.fromCodePoint(codePoint);
  const shift = (character >= "A" && character <= "Z") || SHIFTED_ASCII_SYMBOLS.includes(character);
  return { keysym: codePoint <= 0xff ? codePoint : UNICODE_KEYSYM_BASE + codePoint, shift };
}

export function planTypedText(text: string): TypedTextPlan {
  const codePoints = Array.from(text, (character) => character.codePointAt(0) ?? 0);
  if (codePoints.length === 0 || !codePoints.every(isPrintable)) {
    return { kind: "paste" };
  }
  return { kind: "keys", keys: codePoints.map(keyForCodePoint) };
}
