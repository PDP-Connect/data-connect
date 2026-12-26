// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { once } from "node:events";
import { createServer } from "node:net";

// Below every range the kernel hands out itself (Linux from 32768, macOS and Windows from 49152). A port that came from
// `listen(0)` and was closed again can go to any other listener or connection on the machine before it is used.
const FIRST = 20_000;
const PER_PROCESS = 20;
const SLOTS = 600;

let given = 0;

/**
 * A loopback port for a server whose address must be known before it starts, or that must come back at the same address.
 * Test processes that run at the same time get different ports. Where neither matters, listen on 0 instead.
 */
export async function loopbackPort(): Promise<number> {
  // This process's own ports first, then the next slots, in case something else listens there.
  const start = (process.pid % SLOTS) * PER_PROCESS;
  while (given < SLOTS * PER_PROCESS) {
    const port = FIRST + ((start + given++) % (SLOTS * PER_PROCESS));
    if (await isFree(port)) return port;
  }
  throw new Error("no loopback port is free");
}

async function isFree(port: number): Promise<boolean> {
  const probe = createServer();
  try {
    await once(probe.listen(port, "127.0.0.1"), "listening");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") return false;
    throw error;
  }
  probe.close();
  await once(probe, "close");
  return true;
}
