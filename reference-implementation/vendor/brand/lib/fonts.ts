// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import localFont from "next/font/local";

// No font is preloaded. A preload starts when the page's first bytes arrive and shares the link with the page and its
// stylesheets; these files are 0.2 to 0.9 MB each, so on a slow link they delayed the first paint by minutes instead
// of the seconds the page and its stylesheets need. With `swap` the page draws in the fallback face at once and the
// brand face replaces it when it has arrived.
export const brandSans = localFont({
  display: "swap",
  preload: false,
  src: [
    {
      path: "../fonts/InterVariable.ttf",
      style: "normal",
      weight: "100 900",
    },
    {
      path: "../fonts/InterVariable-Italic.ttf",
      style: "italic",
      weight: "100 900",
    },
  ],
  variable: "--font-pdpp-sans",
});

export const brandMono = localFont({
  display: "swap",
  preload: false,
  src: "../fonts/JetBrainsMono-Variable.ttf",
  variable: "--font-pdpp-mono",
  weight: "100 800",
});
