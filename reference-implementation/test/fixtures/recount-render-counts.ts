// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The SQLite recount tests compare these render inputs against the server projection.
export const recountRenderCounts = {
  measuredZero: { total_records: 0, total_records_state: "stale" },
  unobserved: { total_records: 0, total_records_state: "unobserved" },
} as const;
