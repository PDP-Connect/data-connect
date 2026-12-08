// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "export",
  // One build directory per concurrent run (SITE_DIST_DIR), so parallel dev servers do not collide.
  distDir: process.env.SITE_DIST_DIR || ".next",
  images: { unoptimized: true },
  devIndicators: false,
  reactStrictMode: true,
  // The console's own components are imported by path (see tsconfig `@/*`), so the file tracer
  // and the compiler must accept sources outside apps/site.
  outputFileTracingRoot: path.join(__dirname, "../.."),
  // The page imports one mark from the brand barrel; without this, every client component it re-exports ships.
  experimental: { optimizePackageImports: ["@pdpp/brand-react", "lucide-react"] },
  transpilePackages: [
    "pdpp-reference-implementation",
    "@pdpp/brand",
    "@pdpp/brand-react",
    "@pdpp/display",
    "@pdpp/operator-ui",
  ],
  webpack(config) {
    // The console's components import each other as `@/...`: map it to the console's src.
    config.resolve.alias = {
      ...config.resolve.alias,
      "@": path.join(__dirname, "../console/src"),
    };
    return config;
  },
};

export default nextConfig;
