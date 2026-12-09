"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { DAY_COOKIE, personTimeZone, TIME_ZONE_COOKIE } from "./day-cut.ts";
/**
 * The browser reports its zone only when nothing is saved yet, as a calendar app does: a zone already saved in the
 * cookie wins, so a browser set to another zone never moves the person's days. The day offset follows the same rule,
 * because the saved zone, not the browser, says what it is.
 */
export function useDayCut() {
  const router = useRouter();
  useEffect(() => {
    const readings = [
      [DAY_COOKIE, String(-new Date().getTimezoneOffset())],
      [TIME_ZONE_COOKIE, Intl.DateTimeFormat().resolvedOptions().timeZone],
    ] as const;
    let changed = false;
    const cookies = document.cookie.split("; ");
    const savedZone = cookies.find((cookie) => cookie.startsWith(`${TIME_ZONE_COOKIE}=`))?.slice(TIME_ZONE_COOKIE.length + 1);
    if (savedZone !== undefined && personTimeZone(safeDecode(savedZone))) return;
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

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return "";
  }
}
