// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Whether an uploaded file can be opened as the type its name claims.
 *
 * A connector's own format check is the better one, but it is not always
 * present on a server. This check knows nothing about any connector: it refuses
 * only what no importer could read, such as an unfinished .zip download or a
 * picture renamed to .csv. A file that passes can still be the wrong export.
 */

import { open } from "node:fs/promises";
import { extname } from "node:path";

export interface UnreadableUpload {
  readonly remediation: string;
  readonly status: "empty" | "unsupported";
}

const EDGE_BYTES = 64 * 1024;
// A zip ends with this record, then a comment of at most 65,535 bytes.
const ZIP_END_RECORD = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const ZIP_END_RECORD_BYTES = 22;
const ZIP_TAIL_BYTES = ZIP_END_RECORD_BYTES + 65_535;
const TEXT_EDGES: Readonly<Record<string, { readonly end: RegExp; readonly start: RegExp } | null>> = {
  ".csv": null,
  ".json": { end: /[\]}]$/, start: /^[[{]/ },
  ".txt": null,
  ".xml": { end: />$/, start: /^</ },
};

function textEncoding(head: Buffer): "utf-16be" | "utf-16le" | "utf-8" {
  if (head[0] === 0xff && head[1] === 0xfe) return "utf-16le";
  if (head[0] === 0xfe && head[1] === 0xff) return "utf-16be";
  return "utf-8";
}

export async function unreadableUpload(path: string, fileName: string): Promise<UnreadableUpload | null> {
  const extension = extname(fileName).toLowerCase();
  const isZip = extension === ".zip";
  if (!(isZip || Object.hasOwn(TEXT_EDGES, extension))) return null;
  const unsupported: UnreadableUpload = {
    remediation: `This file can't be read as a ${extension} file. Choose the original export.`,
    status: "unsupported",
  };

  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const read = async (position: number, length: number) => {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, position);
      return buffer.subarray(0, bytesRead);
    };
    if (isZip) {
      const length = Math.min(size, ZIP_TAIL_BYTES);
      const tail = await read(size - length, length);
      return tail.includes(ZIP_END_RECORD) ? null : unsupported;
    }

    const head = await read(0, Math.min(size, EDGE_BYTES));
    const encoding = textEncoding(head);
    if (encoding === "utf-8" && head.includes(0)) return unsupported;
    const decoder = new TextDecoder(encoding);
    const start = decoder.decode(head).trimStart();
    if (!start && size <= EDGE_BYTES) return { remediation: "The file has nothing in it.", status: "empty" };
    const edges = TEXT_EDGES[extension];
    if (!edges) return null;
    // Whole UTF-16 characters start on an even byte.
    const tailStart = Math.max(0, size - EDGE_BYTES);
    const tail = await read(tailStart - (tailStart % 2), EDGE_BYTES + 1);
    return edges.start.test(start) && edges.end.test(decoder.decode(tail).trimEnd()) ? null : unsupported;
  } finally {
    await file.close();
  }
}
