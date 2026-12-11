"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useRouter, useSearchParams } from "next/navigation";
import { recordOrderHref } from "./record-order-url.ts";

export function RecordOrderSelect({
  currentOrder,
  pathname,
}: {
  currentOrder: "asc" | "desc";
  pathname: string;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const currentSearch = searchParams?.toString() ?? "";

  return (
    <label className="rr-g-filter">
      <span>Sort</span>
      <select
        aria-label="sort records"
        className="rr-g-select"
        onChange={(event) => {
          router.replace(recordOrderHref(pathname, currentSearch, event.currentTarget.value as "asc" | "desc"), {
            scroll: false,
          });
        }}
        value={currentOrder}
      >
        <option value="desc">Newest first</option>
        <option value="asc">Oldest first</option>
      </select>
    </label>
  );
}
