// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// File uploads running in this window. Settings reads them when you ask to quit,
// because an upload that is cut off is lost with no sync record to show for it.
// Module state outlives page navigation inside the app, which the form's own state does not.
const active = new Map<symbol, string>();

/** Marks one upload as running. Call the returned function when it ends, however it ends. */
export function beginUpload(fileName: string): () => void {
  const key = Symbol(fileName);
  active.set(key, fileName);
  return () => { active.delete(key); };
}

export function uploadsInProgress(): readonly string[] {
  return [...active.values()];
}
