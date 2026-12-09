// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { EventEmitter } from "node:events";
import type { Readable } from "node:stream";

/** The canonical reporter is the only ordinary writer on this inherited pipe. */
export const ACCOUNTING_REPORTER_FD = 3;

interface ChildWithPipedOutput extends EventEmitter {
  stderr: Readable | null;
  stdout: Readable | null;
}

/** Collect both output streams until Node confirms the process and stdio are closed. */
export function collectChildProcessOutput(child: ChildWithPipedOutput, onChunk?: () => void): Promise<string> {
  return new Promise((resolve) => {
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      onChunk?.();
      output += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      onChunk?.();
      output += chunk.toString();
    });
    child.once("close", () => resolve(output));
  });
}

/** The parent accounts only this stream. A broken pipe must not count a partial run. */
export function collectReporterOutput(
  child: EventEmitter,
  reporterPipe: Readable | null,
  onChunk: (chunk: string) => void
): Promise<string> {
  if (!reporterPipe) return Promise.resolve("");
  return new Promise((resolve) => {
    let output = "";
    let streamFailed = false;
    reporterPipe.setEncoding("utf8");
    reporterPipe.on("data", (chunk: string) => {
      onChunk(chunk);
      output += chunk;
    });
    reporterPipe.once("error", () => { streamFailed = true; });
    child.once("close", () => resolve(streamFailed ? "" : output));
  });
}
