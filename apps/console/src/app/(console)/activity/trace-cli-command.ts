// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Characters that need no quoting in a POSIX shell word. */
const SAFE_WORD = /^[A-Za-z0-9_.:@%+=,/-]+$/;

/** A control character cannot be typed or pasted as part of one argument. */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * The command a person copies to open a trace from a POSIX shell, or null when
 * the id cannot be one argument of it.
 *
 * The trace id comes from the page address, so it can hold anything. An empty
 * id, an id with a control character (a line break would split the command, a
 * NUL cannot be an argument at all) and an id that starts with "-" (it would be
 * read as an option) get no command. Any other id with a character the shell
 * treats as syntax is wrapped in single quotes (an embedded single quote is
 * closed, escaped and reopened), so pasting the command runs the one command
 * with the id as its one argument.
 */
export function traceCliCommand(traceId: string): string | null {
  if (!traceId || traceId.startsWith("-") || hasControlCharacter(traceId)) {
    return null;
  }
  const word = SAFE_WORD.test(traceId) ? traceId : `'${traceId.replaceAll("'", `'\\''`)}'`;
  return `pdpp ref trace show ${word}`;
}
