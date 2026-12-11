// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import { join } from "node:path";
import { LocalDeviceBlobSpool } from "./local-device-blob-spool.ts";

const spool = new LocalDeviceBlobSpool({ root: process.argv[2] });
const realOpen = fs.open;
let opened;
const tempOpened = new Promise((resolve) => {
  opened = resolve;
});
fs.open = (path, flags, mode, callback) =>
  realOpen(path, flags, mode, (error, fd) => {
    callback(error, fd);
    if (!error) {
      opened(path);
    }
  });
const result = spool.put(
  (async function* () {
    yield "first ";
    const path = await tempOpened;
    process.send({ temp: path.slice(join(process.argv[2], "tmp").length + 1) });
    await new Promise((resolve) => process.once("message", resolve));
    yield "second";
  })()
);
try {
  process.send({ entry: await result });
} catch (error) {
  process.send({ error: String(error) });
}
process.disconnect();
