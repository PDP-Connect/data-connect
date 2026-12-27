// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The statuses a correlation filter asks for, or null when it asks for none in particular. */
export function wantedStatuses(filters: { readonly status?: string | readonly string[] | null }): readonly string[] | null {
  const wanted = [filters.status ?? []].flat().filter(Boolean);
  return wanted.length > 0 ? wanted : null;
}
