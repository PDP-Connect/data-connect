// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Which test file emits each configured named-skip row. A run that selects only some files owes only the
// rows those files emit; a run of everything owes every row.

/**
 * Rows whose title is built from a template literal, so the whole title is not in any source. Each entry is
 * the fixed start of the title and the one file that builds it. The inventory test checks the file still
 * holds that text.
 */
export const GENERATED_ROW_FILES: readonly (readonly [titleStart: string, file: string])[] = [
  ["PostgreSQL device-ingest conformance: ", "test/device-ingest-conformance.test.ts"],
  ["PostgreSQL: stale ", "test/connector-manifest-revision-fence.test.ts"],
];

/** The files that emit `row`: those whose source holds the whole title, else the file of its generated start. */
export function filesEmittingRow(row: string, sources: ReadonlyMap<string, string>): string[] {
  const holding = [...sources].filter(([, source]) => source.includes(row)).map(([file]) => file);
  if (holding.length > 0) {
    return holding;
  }
  const generated = GENERATED_ROW_FILES.find(([titleStart]) => row.startsWith(titleStart));
  return generated !== undefined && sources.has(generated[1]) ? [generated[1]] : [];
}

/**
 * The configured rows a run owes: those emitted by a selected file. A row no file emits is owed by every
 * run, so a row left behind by a deleted or renamed test still fails.
 */
export function namedSkipRowsOwedBy(
  configured: readonly string[],
  selectedFiles: ReadonlySet<string>,
  sources: ReadonlyMap<string, string>
): string[] {
  return configured.filter((row) => {
    const emitting = filesEmittingRow(row, sources);
    return emitting.length === 0 || emitting.some((file) => selectedFiles.has(file));
  });
}
