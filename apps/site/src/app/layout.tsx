// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { brandMono, brandSans } from "@pdpp/brand/fonts";
import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "DataConnect",
  description: "DataConnect lets ChatGPT or Claude read your own records, only the ones you approve.",
};

/** Follow the system theme before first paint; the app's tokens switch on data-theme. No toggle. */
const FOLLOW_SYSTEM = `(function(){var m=matchMedia("(prefers-color-scheme: dark)");function s(){document.documentElement.dataset.theme=m.matches?"dark":"light"}s();m.addEventListener("change",s)})()`;

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html className={`${brandSans.variable} ${brandMono.variable}`} lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: FOLLOW_SYSTEM }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
