// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Use the first repeated value, matching URLSearchParams.get(). */
export function firstRecordPageParam(value: string | readonly string[] | undefined): string | undefined {
  return typeof value === "string" ? value : value?.[0];
}

export function recordOrderHref(pathname: string, currentSearch: string, order: "asc" | "desc"): string {
  const params = new URLSearchParams(currentSearch);
  params.delete("cursors");
  params.set("order", order);
  return `${pathname}?${params.toString()}`;
}
