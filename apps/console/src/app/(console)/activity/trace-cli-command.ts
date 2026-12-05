// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Characters that need no quoting in a POSIX shell word. */
const SAFE_WORD = /^[A-Za-z0-9_.:@%+=,/-]+$/;

/**
 * The command a person copies to open a trace from a terminal.
 *
 * The trace id comes from the page address, so it can hold anything. A word
 * with a character the shell treats as syntax is wrapped in single quotes
 * (an embedded single quote is closed, escaped and reopened), so pasting the
 * command runs the one command with the id as its one argument.
 */
export function traceCliCommand(traceId: string): string {
  const word = SAFE_WORD.test(traceId)
    ? traceId
    : `'${traceId.replaceAll("'", `'\\''`)}'`;
  return `pdpp ref trace show ${word}`;
}
