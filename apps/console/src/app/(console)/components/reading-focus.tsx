"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { useEffect } from "react";

/** Brings the message the person opened into view; the page is otherwise server-drawn. */
export function ReadingFocus() {
  useEffect(() => {
    document.querySelector("[data-focus]")?.scrollIntoView({ block: "center" });
  }, []);
  return null;
}
