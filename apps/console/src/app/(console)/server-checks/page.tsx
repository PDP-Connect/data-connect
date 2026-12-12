// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { redirect } from "next/navigation";

export default async function LegacyTroubleshooting({ searchParams }: { searchParams?: Promise<Record<string, string | string[] | undefined>> }) {
  const query = new URLSearchParams();
  const input = await searchParams;
  for (const key of ["demo", "error", "notice"]) {
    const value = input?.[key];
    if (typeof value === "string") query.set(key, value);
  }
  redirect(query.size ? `/settings/troubleshooting?${query}` : "/settings/troubleshooting");
}
