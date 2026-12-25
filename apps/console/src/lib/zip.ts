// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { crc32 } from "node:zlib";

/** 1 January 1980, the first date a zip file can hold: the same content always gives the same file. */
const FIRST_DOS_DATE = 0x21;
const VERSION_NEEDED = 20;
const UTF8_NAMES = 0x08_00;

/** A zip file (PKWARE APPNOTE 4.3) of a few small files, stored without compression. */
export function zipOf(files: Readonly<Record<string, Uint8Array>>): Buffer {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [path, content] of Object.entries(files)) {
    const name = Buffer.from(path, "utf8");
    // Version, flags, method (0: stored), time, date, checksum, both sizes, name length, extra length.
    const shared = Buffer.alloc(26);
    shared.writeUInt16LE(VERSION_NEEDED, 0);
    shared.writeUInt16LE(UTF8_NAMES, 2);
    shared.writeUInt16LE(FIRST_DOS_DATE, 8);
    shared.writeUInt32LE(crc32(content), 10);
    shared.writeUInt32LE(content.length, 14);
    shared.writeUInt32LE(content.length, 18);
    shared.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from("PK\u0003\u0004"), shared, name, content]);
    const entryTail = Buffer.alloc(14);
    entryTail.writeUInt32LE(offset, 10);
    directory.push(Buffer.concat([Buffer.from("PK\u0001\u0002"), Buffer.from([VERSION_NEEDED, 0]), shared, entryTail, name]));
    parts.push(local);
    offset += local.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(directory.length, 4);
  end.writeUInt16LE(directory.length, 6);
  end.writeUInt32LE(central.length, 8);
  end.writeUInt32LE(offset, 12);
  return Buffer.concat([...parts, central, Buffer.from("PK\u0005\u0006"), end]);
}
