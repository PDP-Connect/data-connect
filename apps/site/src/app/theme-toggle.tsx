// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import { Moon, Sun } from "lucide-react";

/** Where the visitor's own choice is kept. layout.tsx reads it before first paint. */
export const THEME_KEY = "site-theme";

/** The other theme from the one the page shows now. */
export function otherTheme(shown: string | undefined): "dark" | "light" {
  return shown === "dark" ? "light" : "dark";
}

/**
 * Switches the page between light and dark and remembers it. Both glyphs are rendered and the stylesheet shows the
 * one for the current theme, so the server's markup is right for either and nothing waits for script to look correct.
 */
export function ThemeToggle({ className }: { className?: string }) {
  return (
    <button
      aria-label="Switch between light and dark"
      className={className}
      onClick={() => {
        const next = otherTheme(document.documentElement.dataset.theme);
        document.documentElement.dataset.theme = next;
        try {
          localStorage.setItem(THEME_KEY, next);
        } catch {
          // Private windows can refuse storage; the page still switches for this visit.
        }
      }}
      type="button"
    >
      <Moon aria-hidden="true" className="site-theme__glyph" data-for="light" />
      <Sun aria-hidden="true" className="site-theme__glyph" data-for="dark" />
    </button>
  );
}
