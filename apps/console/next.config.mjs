// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import path from "node:path";
import { fileURLToPath } from "node:url";
import { manualUploadMaxBytesAsNextBodySizeString } from "pdpp-reference-implementation/manual-upload-limits";
import { collectAllowedDevOrigins } from "./scripts/dev-origins.ts";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

const allowedDevOrigins = process.env.NODE_ENV === "production" ? [] : collectAllowedDevOrigins();

function parseBuildWorkers(value) {
  if (!value) {
    return 1;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

const buildWorkers = parseBuildWorkers(process.env.PDPP_WEB_BUILD_WORKERS);
// Shared with the RI route's own bodyLimit (server/manual-upload-limits.ts) —
// both read the SAME module so this ceiling cannot silently diverge into two
// independently-maintained literals.
const manualUploadBodyLimit = manualUploadMaxBytesAsNextBodySizeString();

/** @type {import('next').NextConfig} */
const nextConfig = {
  distDir: process.env.PDPP_TEST_NEXT_DIST_DIR ?? ".next",
  ...(allowedDevOrigins.length > 0 ? { allowedDevOrigins } : {}),
  experimental: {
    cpus: buildWorkers,
    proxyClientMaxBodySize: manualUploadBodyLimit,
    serverActions: {
      bodySizeLimit: manualUploadBodyLimit,
    },
    useTypeScriptCli: true,
  },
  // Off everywhere: the dev-only "N" build-status badge (bottom-left, fixed
  // position) never ships in a production build regardless of this flag —
  // `next build`/`next start` don't include next-devtools — but it visually
  // overlaps small-viewport UI (e.g. a mobile sticky action bar) in `next
  // dev`, which is where this app's screenshots and manual review happen.
  devIndicators: false,
  output: "standalone",
  serverExternalPackages: ["@tnunamak/gozar"],
  // sharp ships prebuilt binaries for both glibc and musl per platform, and Next's
  // file tracer can't tell at build time which one the deploy target needs, so it
  // conservatively includes both. The console never runs on musl, but linuxdeploy
  // (the Tauri Linux AppImage bundler) walks every .node file's ELF deps and treats
  // the musl-only libc.musl-x86_64.so.1 reference as an unresolvable dependency,
  // hard-failing the whole bundle. Exclude the musl variant so it never reaches the
  // standalone output that gets packaged into the AppImage.
  outputFileTracingExcludes: {
    "*": ["**/node_modules/@img/sharp-linuxmusl-x64/**", "**/node_modules/@img/sharp-libvips-linuxmusl-x64/**"],
  },
  outputFileTracingIncludes: {
    "/llms-full.txt": ["../../docs/agent-skills/**/*.md"],
    "/llms.txt": ["../../docs/agent-skills/**/*.md"],
    "/well-known/skills/**": ["../../docs/agent-skills/**/*.md"],
    // The icon resolver reads this offline corpus by path at runtime rather
    // than importing each SVG, so Next's standalone tracer cannot infer it. The
    // package is a dependency of this app, so pnpm links it under this app's
    // own node_modules, not the repository root's.
    "/*": ["node_modules/simple-icons/data/simple-icons.json", "node_modules/simple-icons/icons/*.svg"],
  },
  outputFileTracingRoot: path.join(__dirname, "../.."),
  reactStrictMode: true,
  typescript: {
    tsconfigPath: "tsconfig.build.json",
  },
  // biome-ignore lint/suspicious/useAwait: Preserves an established runtime, ordering, async, accessibility, or source-shape contract; covered by package verification.
  async redirects() {
    return [
      {
        destination: "/icon",
        permanent: false,
        source: "/favicon.ico",
      },
      // Retire the old Console page addresses. The source aliases and renamed
      // children must win before their parent families. The interaction pages
      // and handlers under /connect still use their original addresses.
      { source: "/sources/deployment", destination: "/server-checks", permanent: true },
      { source: "/sources/schedules", destination: "/schedules", permanent: true },
      { source: "/sources/stream-playground", destination: "/stream-playground", permanent: true },
      { source: "/sources/:rest*", destination: "/data-sources/:rest*", permanent: true },
      { source: "/syncs/:rest*", destination: "/sync-history/:rest*", permanent: true },
      { source: "/connect", destination: "/connect-an-app", permanent: true },
      { source: "/connect/technical", destination: "/connect-an-app/technical", permanent: true },
      {
        source: "/deployment/tokens/:rest*",
        destination: "/server-checks/access-for-scripts-and-tools/:rest*",
        permanent: true,
      },
      {
        source: "/deployment/provider-apps",
        destination: "/server-checks/sign-in-apps-for-data-sources",
        permanent: true,
      },
      { source: "/deployment/:rest*", destination: "/server-checks/:rest*", permanent: true },
      { source: "/event-subscriptions/:rest*", destination: "/webhooks/:rest*", permanent: true },
      { source: "/settings/packages", destination: "/settings/data-source-updates", permanent: true },
      { source: "/settings/sign-in", destination: "/settings/password-and-sign-in", permanent: true },
      { source: "/settings/developers", destination: "/settings/for-developers", permanent: true },
      { source: "/apps/packages/:rest*", destination: "/apps/grant-packages/:rest*", permanent: true },
      {
        source: "/apps/bootstrap",
        destination: "/server-checks/access-for-scripts-and-tools",
        permanent: true,
      },
      // Apps and Activity used to live at /grants and /audit. Old links and
      // bookmarks keep working: the redirect is permanent and keeps sub-paths and
      // the query string. `POST /grants/:grantId/revoke` is the authorization
      // server's protocol endpoint (proxy.ts rewrites it to the AS), not a page,
      // so only that one-segment address is excluded here: a redirect would send that POST to a console page
      // that does not serve it. Config redirects run before the proxy.
      {
        destination: "/apps",
        permanent: true,
        source: "/grants",
      },
      { source: "/grants/packages", destination: "/apps/grant-packages", permanent: true },
      {
        source: "/grants/packages/:rest((?!revoke$).+)",
        destination: "/apps/grant-packages/:rest",
        permanent: true,
      },
      {
        source: "/grants/bootstrap",
        destination: "/server-checks/access-for-scripts-and-tools",
        permanent: true,
      },
      {
        destination: "/apps/:rest",
        permanent: true,
        source: "/grants/:rest((?![^/]+/revoke$).+)",
      },
      {
        destination: "/activity",
        permanent: true,
        source: "/audit",
      },
      {
        destination: "/activity/:rest+",
        permanent: true,
        source: "/audit/:rest+",
      },
    ];
  },
  // biome-ignore lint/suspicious/useAwait: Preserves an established runtime, ordering, async, accessibility, or source-shape contract; covered by package verification.
  async rewrites() {
    return [
      {
        destination: "/api/reachability/service-proof",
        source: "/.well-known/gozar/service",
      },
      {
        destination: "/well-known/oauth-authorization-server",
        source: "/.well-known/oauth-authorization-server",
      },
      {
        destination: "/well-known/oauth-protected-resource/:path*",
        source: "/.well-known/oauth-protected-resource/:path*",
      },
      {
        destination: "/well-known/oauth-protected-resource",
        source: "/.well-known/oauth-protected-resource",
      },
      {
        destination: "/well-known/skills/:path*",
        source: "/.well-known/skills/:path*",
      },
      {
        destination: "/llms.txt",
        source: "/.well-known/llms.txt",
      },
    ];
  },
  // Transpile the reference-implementation workspace package so Next can
  // consume its TypeScript sources directly once shim pairs (.js + .d.ts)
  // collapse into single .ts exports. Without this, Next's bundler would
  // reject .ts entries from a node_modules-resolved workspace package.
  transpilePackages: [
    "pdpp-reference-implementation",
    "@pdpp/brand",
    "@pdpp/brand-react",
    "@pdpp/operator-ui",
    "@pdpp/polyfill-connectors",
  ],
  // Browser tests build with NEXT_PUBLIC_ASK_E2E=1 to swap a scripted model into
  // Ask (see app/(console)/chat/ask-lazy.tsx). Always defining the variable lets a
  // normal build fold that branch away and leave the scripted model out of the bundle.
  env: { NEXT_PUBLIC_ASK_E2E: process.env.NEXT_PUBLIC_ASK_E2E ?? "" },
  webpack(config) {
    config.resolve.alias = {
      ...config.resolve.alias,
      "@": path.join(__dirname, "src"),
    };
    return config;
  },
};

export default nextConfig;
