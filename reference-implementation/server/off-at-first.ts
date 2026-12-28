// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A connector may mark a stream as off at first: `"selected_by_default": false` in its manifest.
 *
 * The mark is a proposal for NEW sources only. It is read once, when a source is added, and written into that source's
 * own settings. From then on the owner's choice is the only thing that counts: no connector update changes a source
 * that exists. A reader that does not know the mark keeps every stream.
 *
 * This module is the only place that knows the name of the mark.
 */

const MARK = "selected_by_default";

/** The streams a manifest marks as off at first. A manifest that would leave nothing on marks none. */
export function streamsOffAtFirst(manifest: unknown): readonly string[] {
  const streams = (manifest as { readonly streams?: unknown } | null | undefined)?.streams;
  if (!Array.isArray(streams)) {
    return [];
  }
  const named = streams.filter(
    (stream): stream is Record<string, unknown> & { name: string } =>
      typeof stream === "object" && stream !== null && typeof (stream as { name?: unknown }).name === "string"
  );
  const off = named.filter((stream) => stream[MARK] === false).map((stream) => stream.name);
  return off.length < named.length ? off : [];
}
