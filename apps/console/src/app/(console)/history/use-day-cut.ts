"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { DAY_COOKIE, TIME_ZONE_COOKIE } from "./day-cut.ts";
export function useDayCut() {
  const router = useRouter();
  useEffect(() => {
    const readings = [
      [DAY_COOKIE, String(-new Date().getTimezoneOffset())],
      [TIME_ZONE_COOKIE, Intl.DateTimeFormat().resolvedOptions().timeZone],
    ] as const;
    let changed = false;
    const cookies = document.cookie.split("; ");
    for (const [name, value] of readings) {
      if (!value) continue;
      const encoded = encodeURIComponent(value);
      if (cookies.includes(`${name}=${encoded}`)) continue;
      document.cookie = `${name}=${encoded}; Path=/; Max-Age=31536000; SameSite=Lax`;
      changed = true;
    }
    if (changed) router.refresh();
  }, [router]);
}
