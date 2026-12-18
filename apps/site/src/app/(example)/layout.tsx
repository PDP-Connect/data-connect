// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The root of the example page only. It is the app's own root layout (apps/console/src/app/layout.tsx) as far as the page's look depends on it:
// its stylesheet (example.css), its fonts, and what it puts on <html>. It carries none of the site's styles or scripts. The app's layout also
// reads a cookie for the density and wraps the page in a theme provider; a static page has no cookie, and the provider would write the theme
// back into a cookie of the site's own address and fight the page around the frame, so the theme is taken from that page instead (FOLLOW_THEME).

import { brandMono, brandSans } from "@pdpp/brand/fonts";
import type { ReactNode } from "react";
import { normalizeDensity } from "@/components/density/density-state.ts";
import { cn } from "@/lib/utils.ts";
import "./example.css";
import { FOLLOW_THEME } from "./approval-example/frame-scripts.ts";

export default function ExampleLayout({ children }: { children: ReactNode }) {
  return (
    <html className={cn(brandSans.variable, brandMono.variable)} data-density={normalizeDensity(undefined)} lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: FOLLOW_THEME }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
