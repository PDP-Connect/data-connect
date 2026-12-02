// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";
import { PendingButton } from "../components/pending-button.tsx";
import type { ReactNode } from "react";

export function filterHref(path: string, entries: Iterable<[string, FormDataEntryValue]>): string {
  const query=new URLSearchParams();
  for(const [key,value] of entries) if(typeof value==="string" && value)query.set(key,value);
  return `${path}${query.size ? `?${query}` : ""}`;
}
export function HistoryFilters({ path, children }: {path:string;children:ReactNode}) {
  return <form action={path} className="rr-g-filters" onChange={event=>event.currentTarget.requestSubmit()}>{children}<noscript><PendingButton tone="filled" type="submit" pendingLabel="Working…">Show</PendingButton></noscript></form>;
}
