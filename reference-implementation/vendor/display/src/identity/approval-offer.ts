// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Lists a source keeps about its own collection, not records a person shares: what was backed up, cached or
 * configured, how a run went. No approval page offers them, so an approval made on either page never includes them.
 */
const APPROVAL_BOOKKEEPING_KINDS = new Set(["backup_inventory", "cache_inventory", "coverage_diagnostics", "config_inventory", "context_mode", "session_index"]);

/**
 * Whether an approval page offers this type of data. The server-drawn picker and the app's picker both ask this one
 * rule, so they offer the same set. The server still grants exactly the types a request names.
 */
export function isApprovalOfferedKind(name: string): boolean {
  return !APPROVAL_BOOKKEEPING_KINDS.has(name);
}
