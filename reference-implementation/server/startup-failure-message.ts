// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

const MESSAGES: Readonly<Record<string, string>> = {
  EADDRINUSE: "DataConnect could not start because a port it needs is already in use. Check whether another instance is running.",
  ENOSPC: "DataConnect could not start because the disk is full. Free some space, then try again.",
};

/** The words of the log line for a server that could not start. The error itself is logged beside them. */
export function startupFailureMessage(error: unknown): string {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return (typeof code === "string" && MESSAGES[code]) || "startup failed";
}
