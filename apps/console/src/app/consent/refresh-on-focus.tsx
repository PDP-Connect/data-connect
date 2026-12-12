// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

/**
 * Reads the page's data again each time the person comes back to it, and never on a timer. The permission page
 * with no data sources sends the person to add one in another tab; when they return, a source that has arrived is
 * on the page and can be ticked and allowed. The server draws the page from the person's own sources, so there is
 * nothing to compare here.
 */
export function RefreshOnFocus() {
  const router = useRouter();
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "visible") router.refresh();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [router]);
  return null;
}
