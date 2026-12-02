// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";
import { useEffect, useState } from "react";

export function useAddSourceSearch(query: string) {
  const [searchText, setSearchText] = useState(query);
  useEffect(() => {
    const restore = () => setSearchText(new URL(window.location.href).searchParams.get("source_q") ?? "");
    restore();
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [query]);
  const update = (value: string) => {
    setSearchText(value);
    const url = new URL(window.location.href);
    if (value) url.searchParams.set("source_q", value);
    else url.searchParams.delete("source_q");
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  };
  return [searchText, update] as const;
}
