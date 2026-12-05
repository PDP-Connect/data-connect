// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Reads the `packages:` table of a pnpm-lock.yaml without a YAML library.
// The lock checks that gate a pull request run before any install, with only
// Node on the runner, so they cannot import a package. pnpm writes the table
// in a fixed layout: the pinned pnpm itself comes first as its own YAML
// document, the project is the last document, and each package is a two-space
// key followed by four-space fields.

const KEY_LINE = /^ {2}('(?:[^']|'')*'|"(?:[^"\\]|\\.)*"|[^\s'"].*?):\s*$/
const FIELD_LINE = /^ {4}([A-Za-z]+):\s*(.*)$/

function unquote(key) {
  if (key.startsWith("'")) return key.slice(1, -1).replaceAll("''", "'")
  if (key.startsWith('"')) return JSON.parse(key)
  return key
}

/**
 * @param {string} text the lock file contents
 * @returns {Map<string, { integrity?: string }>} package key to its locked
 *   resolution, in file order
 */
export function lockPackages(text) {
  // A lock checked out with CRLF line endings must read the same as one with LF.
  const project = text.replace(/\r\n?/g, "\n").split(/^---\s*$/m).at(-1)
  const lines = project.split("\n")
  const packages = new Map()
  const start = lines.indexOf("packages:")
  if (start === -1) return packages
  let current
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break
    const key = KEY_LINE.exec(line)
    if (key) {
      current = {}
      packages.set(unquote(key[1]), current)
      continue
    }
    const field = FIELD_LINE.exec(line)
    if (field && current && field[1] === "resolution") {
      current.integrity = /integrity:\s*([^,}\s]+)/.exec(field[2])?.[1]
    }
  }
  return packages
}
