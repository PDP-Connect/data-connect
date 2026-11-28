// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";
import { useEffect } from "react";
import { useRouter } from "next/navigation";
/** Approvals and app access have no owner-live topic. Refresh a visible page every five seconds. */
export function RefreshConnect() {
  const router = useRouter();
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, 5000);
    return () => clearInterval(timer);
  }, [router]);
  return null;
}
