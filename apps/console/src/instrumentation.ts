// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Next runs this once when the console starts, in the process that has its HTTP server. */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { allowLongUploads } = await import("./lib/long-uploads.ts");
    allowLongUploads();
  }
}
