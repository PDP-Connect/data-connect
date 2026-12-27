// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Process-local evidence, never a new durable migration flag. */
let complete = false;
let checked = false;
export function runHistoryFreshnessReady(): boolean {
  return complete;
}

export async function proveRunHistoryFreshnessComplete(probe: () => Promise<boolean>): Promise<void> {
  if (checked) return;
  checked = true;
  try {
    complete = await probe();
  } catch {
    // Unknown completeness preserves the original event reader.
  }
}
