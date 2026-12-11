// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useEffect } from "react";
import { DEVELOPER_MODE_ANCHOR, DEVELOPER_MODE_HREF } from "./developer-mode-target.ts";

export function followLegacyDeveloperModeLink(location: Pick<Location, "hash" | "replace">) {
  if (location.hash === `#${DEVELOPER_MODE_ANCHOR}`) location.replace(DEVELOPER_MODE_HREF);
}

export function LegacyDeveloperModeLink() {
  useEffect(() => {
    const follow = () => followLegacyDeveloperModeLink(window.location);
    follow();
    window.addEventListener("hashchange", follow);
    return () => window.removeEventListener("hashchange", follow);
  }, []);
  return null;
}
