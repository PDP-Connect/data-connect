// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { LAUNCH_COLORS } from "@pdpp/brand/launch-colors"
import type { MetadataRoute } from "next"
import { getProductIdentity } from "./(console)/lib/product-identity.ts"

// background_color/theme_color use the HONEST LIGHT first-paint color (the
// `:root --background` token). The console defaults to the system theme, so
// hardcoding dark here gives a light-OS user a wrong dark splash. Browsers
// override the splash to dark on a dark OS via the CSS @media rule, so light is
// the correct pre-CSS placeholder. Sourced from LAUNCH_COLORS (single source of
// truth) — manifests cannot carry oklch() or CSS vars, hence the imported hex.
export default function manifest(): MetadataRoute.Manifest {
  const identity = getProductIdentity()
  return {
    background_color: LAUNCH_COLORS.light,
    description: identity.description,
    display: "standalone",
    // Chrome mints an installed app (a WebAPK) only when the manifest has raster icons: 192 and 512 PNG, as
    // `any` and as `maskable`. With only an SVG, Android adds a plain shortcut that shows as "Web App". The SVG
    // stays for browsers that use it. The maskable icon is full-bleed with the mark inside the safe zone.
    icons: [
      {
        purpose: "any",
        sizes: "192x192",
        src: "/brand/dataconnect-icon-192.png",
        type: "image/png",
      },
      {
        purpose: "any",
        sizes: "512x512",
        src: "/brand/dataconnect-icon-512.png",
        type: "image/png",
      },
      {
        purpose: "maskable",
        sizes: "512x512",
        src: "/brand/dataconnect-icon-maskable-512.png",
        type: "image/png",
      },
      {
        purpose: "any",
        sizes: "any",
        src: "/brand/dataconnect-mark.svg",
        type: "image/svg+xml",
      },
    ],
    // Several people use this console, and it is not only on a desktop, so the installed name is the product's.
    name: identity.name,
    scope: "/",
    short_name: identity.name,
    start_url: "/",
    theme_color: LAUNCH_COLORS.light,
  }
}
