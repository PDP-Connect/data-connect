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
  // The picture a pasted link shows: the page's own opening (public/shots/MAKING.md).
  metadataBase: new URL("https://dataconnectapp.com"),
  openGraph: { images: [{ alt: "Your AI, meet your life. Services around one answer an AI gave from them.", height: 630, url: "/share.png", width: 1200 }], siteName: "DataConnect", type: "website" },
  twitter: { card: "summary_large_image", images: ["/share.png"] },
};

/**
 * Set the theme before first paint; the app's tokens switch on data-theme. The visitor's own choice
 * (theme-toggle.tsx, kept under "site-theme") wins; with none, the page follows the system and keeps following it.
 */
const SET_THEME = `(function(){var m=matchMedia("(prefers-color-scheme: dark)");function own(){try{var v=localStorage.getItem("site-theme");return v==="dark"||v==="light"?v:null}catch(e){return null}}function s(){document.documentElement.dataset.theme=own()||(m.matches?"dark":"light")}s();m.addEventListener("change",s)})()`;

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html className={`${brandSans.variable} ${brandMono.variable}`} lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: SET_THEME }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
