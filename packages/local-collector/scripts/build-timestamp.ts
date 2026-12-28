// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Use a validated release timestamp when the matrix needs byte-identical rows. */
export function resolveBuildTimestamp(fromEnv: string | undefined) {
  // biome-ignore lint/performance/useTopLevelRegex: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
  if (typeof fromEnv === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(fromEnv.trim())) {
    const date = new Date(fromEnv.trim());
    if (Number.isNaN(date.getTime()) || date.toISOString() !== fromEnv.trim()) {
      throw new Error(`PDPP_BUILD_TIMESTAMP is not a valid ISO timestamp: ${fromEnv}`);
    }
    return fromEnv.trim();
  }
  return new Date().toISOString();
}
