// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { brandMono, brandSans } from "@pdpp/brand/fonts";
import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "DataConnect: your AI, meet your life",
  description:
    "DataConnect gathers your messages, health, money, music and code onto your own computer, so ChatGPT, Claude or any AI you choose can work with all of it. Free and open source.",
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
