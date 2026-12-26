// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { gzipSync } from "node:zlib"
import { describe, expect, it, vi } from "vitest"

// Both vendored installer cores read connector archives with the same reader,
// patched for tar 8 (see vendor/data-connectors-tools.md). Each archive here is
// built block by block, so one header field can differ at a time.

const require = createRequire(import.meta.url)
async function readerOf(dependency) {
  const core = require.resolve(`${dependency}/installer-core`)
  const reader = await import(pathToFileURL(join(dirname(core), "tar-stream.mjs")).href)
  return reader.readTarGzEntries
}

function header(path, size, type = "0", { linkName = "", magic = "ustar\x0000", prefix = "", change } = {}) {
  const block = Buffer.alloc(512)
  block.write(path, 0)
  block.write("000644 \0", 100)
  block.write("000000 \0", 108)
  block.write("000000 \0", 116)
  block.write(`${size.toString(8).padStart(11, "0")} `, 124)
  block.write("14700000000 ", 136)
  block.write("        ", 148)
  block.write(type, 156)
  block.write(linkName, 157)
  block.write(magic, 257)
  block.write(prefix, 345)
  change?.(block)
  const sum = block.reduce((total, byte) => total + byte, 0)
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148)
  return block
}
function padded(bytes) {
  return Buffer.concat([bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512)])
}
function file(path, text, type = "0", options) {
  const bytes = Buffer.from(text)
  return Buffer.concat([header(path, bytes.length, type, options), padded(bytes)])
}
function pax(type, records) {
  const body = records.map(([key, value]) => {
    const rest = ` ${key}=${value}\n`
    let length = Buffer.byteLength(rest) + 1
    while (`${length}`.length + Buffer.byteLength(rest) !== length) length += 1
    return `${length}${rest}`
  })
  return file("PaxHeaders/entry", body.join(""), type)
}
const gnuName = (type, name) => file("././@LongLink", `${name}\0`, type, { magic: "ustar  \0" })
const END = Buffer.alloc(1024)
const NUMBER_FIELDS = [["mode", 100], ["owner", 108], ["group", 116], ["time", 136], ["device major", 329], ["device minor", 337], ["access time", 476], ["change time", 488]]
const changed = change => [file("a", "one", "0", { change })]
const archive = (...parts) => gzipSync(Buffer.concat(parts))
const longPath = `${"d/".repeat(70)}profile.mjs`

describe.each(["@opendatalabs/data-connectors-tools", "data-connectors-legacy-installer"])(
  "archive reader of %s",
  dependency => {
    async function read(bytes, options = {}) {
      const readTarGzEntries = await readerOf(dependency)
      const entries = await readTarGzEntries(bytes, { maxUnpackedBytes: 4096, ...options })
      return entries.map(({ path, buffer }) => [path, buffer.toString()])
    }

    it.each([
      ["files and folders", [header("d/", 0, "5"), file("d/a", "one"), file("empty", ""), file("b", "x".repeat(1025))],
        [["d/a", "one"], ["empty", ""], ["b", "x".repeat(1025)]]],
      ["the old file type", [file("a", "one", "\0")], [["a", "one"]]],
      ["a name prefix", [file("a", "one", "0", { prefix: "p/q" })], [["p/q/a", "one"]]],
      ["a GNU long name", [gnuName("L", longPath), file("short", "one"), file("b", "two")], [[longPath, "one"], ["b", "two"]]],
      ["a PAX name", [pax("x", [["path", longPath]]), file("short", "one"), file("b", "two")], [[longPath, "one"], ["b", "two"]]],
      ["a PAX name with a newline", [pax("x", [["path", "a\nb"]]), file("short", "one")], [["a\nb", "one"]]],
      ["a PAX size", [pax("x", [["size", "3"]]), header("a", 1), padded(Buffer.from("one")), file("b", "two")], [["a", "one"], ["b", "two"]]],
      ["PAX times and owners", [pax("g", [["comment", "c"]]), pax("x", [["mtime", "1.5"], ["uname", "builder"]]), file("a", "one")], [["a", "one"]]],
      ["an unusual version without a prefix", changed(block => block.write("01", 263)), [["a", "one"]]],
      ["a binary owner", changed(block => { block.fill(0, 108, 116); block[108] = 0x80; block[115] = 1 }), [["a", "one"]]],
      ["a binary time before 1970", changed(block => block.fill(0xff, 136, 148)), [["a", "one"]]],
      ["bytes after the end", [file("a", "one"), END, Buffer.alloc(700, "z")], [["a", "one"]]],
    ])("reads %s", async (_name, parts, expected) => {
      await expect(read(archive(...parts, END))).resolves.toEqual(expected)
    })

    it.each([
      ["a symbolic link", [header("a", 0, "2", { linkName: "b" })], 'entry type "2"'],
      ["a hard link", [file("b", "one"), header("a", 0, "1", { linkName: "b" })], 'entry type "1"'],
      ["a character device", [header("a", 0, "3")], 'entry type "3"'],
      ["a block device", [header("a", 0, "4")], 'entry type "4"'],
      ["a FIFO", [header("a", 0, "6")], 'entry type "6"'],
      ["a contiguous file", [file("a", "one", "7")], 'entry type "7"'],
      ["a sparse file", [file("a", "one", "S", { magic: "ustar  \0" })], 'entry type "S"'],
      ["an unknown type", [header("a", 0, "Z")], 'entry type "Z"'],
      ["a link name on a file", [file("a", "one", "0", { linkName: "b" })], "link name"],
      ["a GNU long link", [gnuName("K", "b"), file("a", "one")], "long-link"],
      ["a PAX link target", [pax("x", [["linkpath", "b"]]), file("a", "one")], "PAX linkpath"],
      ["an unknown PAX key", [pax("x", [["GNU.sparse.map", "0,1"]]), file("a", "one")], "unsupported PAX key"],
      ["a global PAX name", [pax("g", [["path", "b"]]), file("a", "one")], "global PAX path"],
      ["a global PAX size", [pax("g", [["size", "3"]]), file("a", "one")], "global PAX size"],
      ["two PAX headers", [pax("x", [["path", "b"]]), pax("x", [["path", "c"]]), file("a", "one")], "consecutive"],
      ["a GNU and a PAX header", [gnuName("L", "b"), pax("x", [["path", "c"]]), file("a", "one")], "combines GNU and PAX"],
      ["an empty extended header", [header("p", 0, "x"), file("a", "one")], "empty extended header"],
      ["a header with no entry", [file("a", "one"), pax("x", [["path", "b"]])], "no following entry"],
      ["a folder with a size", [file("d", "one", "5")], "non-zero directory size"],
      ["two entries for one path", [file("a", "one"), file("./a", "two")], "duplicate member destination"],
      ["an unusual version with a prefix", changed(block => { block.write("01", 263); block.write("p", 345) }), "unsupported ustar version"],
      ["bytes after the end of a name", changed(block => block.write("z", 10)), "member name with bytes after its end"],
      ["bytes after the end of a prefix", changed(block => block.write("p\0z", 345)), "name prefix with bytes after its end"],
      ["bytes later in the link name", changed(block => block.write("b", 200)), "link name"],
      ...NUMBER_FIELDS.map(([field, at]) => [`an unreadable ${field}`, changed(block => { block.fill(0, at, at + 8); block[at] = 0x81; block[at + 7] = 1 }), "unreadable number"]),
      ["an extended header without a name", [header("", 13, "x"), padded(Buffer.from("13 comment=c\n")), file("a", "one")], "extended header without a name"],
      ["an entry after an end block", [file("a", "one"), Buffer.alloc(512), file("b", "two")], "after its first end marker"],
    ])("refuses %s", async (_name, parts, message) => {
      await expect(read(archive(...parts, END))).rejects.toThrow(message)
    })

    it("refuses a header with a wrong checksum", async () => {
      const entry = file("a", "one")
      entry[0] = 0x62
      await expect(read(archive(entry, END))).rejects.toThrow("checksum")
    })

    it.each([
      ["no end block", [file("a", "one")], "before two zero blocks"],
      ["one end block", [file("a", "one"), Buffer.alloc(512)], "before two zero blocks"],
      ["part of a header", [file("a", "one"), Buffer.alloc(100, "h")], "middle of a header block"],
      ["part of a file", [header("a", 600), Buffer.alloc(512, "x")], "middle of a member"],
      ["part of a block", [header("a", 600), Buffer.alloc(550, "x")], "middle of a member"],
    ])("refuses an archive that stops after %s", async (_name, parts, message) => {
      await expect(read(archive(...parts))).rejects.toThrow(message)
    })

    it("refuses a compressed stream that is cut off", async () => {
      const complete = archive(file("a", "one"), END)
      await expect(read(complete.subarray(0, complete.length - 12))).rejects.toThrow(/unexpected end/i)
    })

    it("checks every path in full before it reads the file", async () => {
      const paths = ["../a", "/a", longPath]
      for (const path of paths) {
        const validateMemberPath = vi.fn(() => {
          throw new Error("refused path")
        })
        const bytes = archive(pax("x", [["path", path]]), file("short", "one"), END)
        await expect(read(bytes, { validateMemberPath })).rejects.toThrow("refused path")
        expect(validateMemberPath).toHaveBeenCalledExactlyOnceWith(path)
      }
    })

    it("keeps the limits on bytes and entries", async () => {
      const two = archive(file("a", "one"), file("b", "two"), END)
      await expect(read(two, { maxUnpackedBytes: 6, maxEntries: 2 })).resolves.toHaveLength(2)
      await expect(read(two, { maxUnpackedBytes: 5 })).rejects.toThrow("over the 5-byte ceiling")
      await expect(read(two, { maxEntries: 1 })).rejects.toThrow("more than 1 entries")
      await expect(read(two, { maxDecompressedBytes: 1024 })).rejects.toThrow("1024-byte ceiling")
    })

    it("stops reading at the refused entry", async () => {
      let seen = 0
      const large = archive(header("a", 64 * 1024 * 1024), Buffer.alloc(64 * 1024 * 1024), END)
      const observeDecompressedChunk = length => { seen += length }
      await expect(read(large, { observeDecompressedChunk })).rejects.toThrow("over the 4096-byte ceiling")
      expect(seen).toBeLessThan(2 * 1024 * 1024)
    })
  }
)
