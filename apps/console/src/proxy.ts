// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { type NextRequest, NextResponse } from "next/server";
import { OWNER_AUTH_COOKIE_NAME } from "pdpp-reference-implementation/owner-session-constants";
import { SERVICE_CHALLENGE_PATH } from "pdpp-reference-implementation/reachability-service-challenge";
import { resolveReferenceTopology } from "pdpp-reference-implementation/reference-topology";
import { normalizeDashboardReturnTo } from "@/app/(console)/lib/return-to.ts";
import { proxyReferenceRequest, proxyServiceChallenge } from "./app/reference-proxy.ts";
import { HOST_NOT_ALLOWED, isAllowedConsoleHostFor, isAllowedConsoleRequestHost } from "./lib/console-host.ts";
import { markIfFromElsewhere } from "./lib/forward-incoming-request.ts";
import { ORDINARY_BODY_MAX_BYTES, refuseLargeBody } from "./lib/request-body.ts";

export { isAllowedConsoleHostFor };

const referenceTopology = resolveReferenceTopology();
const AS_PROXY_TARGET = referenceTopology.asInternalUrl;

function isAllowedConsoleHost(request: NextRequest): boolean {
  return isAllowedConsoleRequestHost(request.headers.get("host") ?? request.nextUrl.host);
}

// Optimistic auth gate at the proxy layer (Next.js 16 BFF pattern). When
// owner-auth uses opaque server-side sessions, so proxy does cookie-presence
// only for the redirect UX; the DAL ((console)/lib/verify-session.ts) is the
// authoritative gate that asks the AS before any data leaves the server.
//
// Hosted and production console processes must show the sign-in redirect even
// when only the authorization server has the credential. Keep the password
// check for local setups that deliberately enable owner auth outside production.
export function shouldRedirectOwnerToLogin(
  hasSessionCookie: boolean,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const ownerAuthProbablyEnabled =
    env.NODE_ENV === "production" ||
    (typeof env.PDPP_OWNER_PASSWORD === "string" && env.PDPP_OWNER_PASSWORD.length > 0);
  return ownerAuthProbablyEnabled && !hasSessionCookie;
}

// Clean owner-console route prefixes. The console owner control plane lives at
// top-level nouns off root; the overview is `/`. Removed legacy console-prefix
// paths are intentionally not routed or redirected.
const OWNER_ROUTE_PREFIXES = [
  "/settings",
  "/data-sources",
  "/sync-history",
  "/activity",
  "/explore",
  "/chat",
  "/apps",
  "/connect-an-app",
  "/connect",
  "/notifications",
  "/schedules",
  "/server-checks",
  "/device-exporters",
  "/webhooks",
  "/search",
  "/stream-playground",
] as const;

// Is this an owner control-plane page request (as opposed to an AS-proxied
// protocol path)? The overview `/` matches only itself; every section matches
// its prefix at a segment boundary. AS-proxied protocol paths are handled
// earlier and never reach here.
function isOwnerRoute(pathname: string): boolean {
  if (pathname === "/") {
    return true;
  }
  for (const prefix of OWNER_ROUTE_PREFIXES) {
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

function resolveReferenceProxyTarget(pathname: string): string | null {
  // Public protocol paths use route handlers, not middleware rewrites, so
  // responses do not expose Next's internal x-middleware-rewrite target.
  if (pathname === "/agent-connect" || pathname.startsWith("/agent-connect/")) {
    return AS_PROXY_TARGET;
  }
  // `POST /grants/:grantId/revoke` is the authorization server's protocol
  // endpoint, not a console page, so it keeps its protocol address. The console
  // pages that used to share the `/grants` prefix now live under `/apps` and the
  // old page addresses are permanent redirects (next.config.mjs).
  if (/^\/grants\/[^/]+\/revoke$/.test(pathname)) {
    return AS_PROXY_TARGET;
  }
  if (pathname.startsWith("/_ref/")) {
    return AS_PROXY_TARGET;
  }
  if (pathname === "/neko" || pathname.startsWith("/neko/")) {
    return AS_PROXY_TARGET;
  }
  if (pathname.startsWith("/__pdpp/")) {
    return AS_PROXY_TARGET;
  }
  if (pathname === "/connectors" || pathname.startsWith("/connectors/")) {
    return AS_PROXY_TARGET;
  }
  return null;
}

export default async function proxy(request: NextRequest) {
  if (!isAllowedConsoleHost(request)) {
    return new NextResponse(HOST_NOT_ALLOWED, { status: 403 });
  }

  const refused = await refuseLargeBody(request, ORDINARY_BODY_MAX_BYTES);
  if (refused) {
    return refused;
  }

  // PAR and pending approvals still use the AS consent shell. The console
  // page owns challenge requests; preserve that choice when parameters mix.
  if (
    request.nextUrl.pathname === "/consent" &&
    !request.nextUrl.searchParams.has("challenge") &&
    (request.nextUrl.searchParams.has("request_uri") || request.nextUrl.searchParams.has("approval_id"))
  ) {
    return proxyReferenceRequest(request, "as", ["consent"]);
  }

  // Where a standalone server hosts remote access, the resource server answers
  // the service challenge, and its answer binds the Host it received. This is
  // the only proxied path that forwards the public Host unchanged. A desktop
  // supervisor answers it inside the console process instead (see the rewrite
  // in next.config), so that case falls through.
  if (
    request.nextUrl.pathname === SERVICE_CHALLENGE_PATH &&
    request.method === "GET" &&
    process.env.PDPP_MANAGED_DESKTOP_HOST !== "1"
  ) {
    return proxyServiceChallenge(request);
  }

  // AS-proxied protocol paths first, so they are rewritten to the AS rather
  // than caught by the owner-page gate below.
  const proxyTarget = resolveReferenceProxyTarget(request.nextUrl.pathname);
  if (proxyTarget) {
    const requestHeaders = new Headers(request.headers);
    requestHeaders.set("x-forwarded-host", request.headers.get("host") ?? request.nextUrl.host);
    requestHeaders.set("x-forwarded-proto", request.nextUrl.protocol.replace(":", ""));
    markIfFromElsewhere(requestHeaders, request.headers, request.method);
    return NextResponse.rewrite(new URL(`${request.nextUrl.pathname}${request.nextUrl.search}`, proxyTarget), {
      request: {
        headers: requestHeaders,
      },
    });
  }

  if (isOwnerRoute(request.nextUrl.pathname)) {
    // Optimistic auth-redirect: if owner-auth might be enabled and the
    // session cookie is missing, bounce to /owner/login *before* any
    // server component renders. This eliminates the layout-vs-page
    // render race that previously surfaced raw 401s on logged-out
    // owner hits. The DAL ((console)/lib/verify-session.ts) is
    // the authoritative gate; this is purely UX.
      const sessionCookie = request.cookies.get(OWNER_AUTH_COOKIE_NAME);
    if (shouldRedirectOwnerToLogin(Boolean(sessionCookie?.value))) {
        const returnTo = normalizeDashboardReturnTo(`${request.nextUrl.pathname}${request.nextUrl.search}`);
        const loginUrl = new URL("/owner/login", request.nextUrl);
        loginUrl.searchParams.set("return_to", returnTo);
        const redirect = NextResponse.redirect(loginUrl, 307);
        redirect.headers.set("X-Robots-Tag", "noindex, nofollow");
        return redirect;
      }

    const requestHeaders = new Headers(request.headers);
    requestHeaders.set("x-pdpp-return-to", `${request.nextUrl.pathname}${request.nextUrl.search}`);
    // Live operator surface — never indexable, regardless of which layout renders
    // (owner login redirect, server-unreachable shell, or the console itself).
    const response = NextResponse.next({
      request: {
        headers: requestHeaders,
      },
    });
    response.headers.set("X-Robots-Tag", "noindex, nofollow");
    return response;
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    // Owner overview at root.
    "/",
    // First-run setup must pass the same public Host allowlist as other routes.
    "/setup",
    "/invite",
    "/sign-in-help",
    // Clean owner-console sections (redesign-owner-console-product-experience §10.B).
    "/settings",
    "/settings/:path*",
    "/data-sources",
    "/data-sources/:path*",
    "/sync-history",
    "/sync-history/:path*",
    "/activity",
    "/activity/:path*",
    "/explore",
    "/explore/:path*",
    "/chat",
    "/chat/:path*",
    "/apps",
    "/apps/:path*",
    // AS grant-revoke protocol endpoint (rewritten to the AS above). Every other
    // `/grants` address is a redirect to `/apps`, applied before the proxy.
    "/grants/:grantId/revoke",
    "/connect-an-app",
    "/connect-an-app/:path*",
    "/connect/:path*",
    "/notifications",
    "/notifications/:path*",
    "/schedules",
    "/schedules/:path*",
    "/server-checks",
    "/server-checks/:path*",
    "/device-exporters",
    "/device-exporters/:path*",
    "/webhooks",
    "/webhooks/:path*",
    "/search",
    "/search/:path*",
    "/stream-playground",
    "/stream-playground/:path*",
    // Protocol / AS-proxy paths.
    "/.well-known/:path*",
    "/oauth/:path*",
    "/agent-connect",
    "/agent-connect/:path*",
    "/introspect",
    // Uploads and record batches have large bodies. Next would keep a copy of
    // each, so their own route handlers pass them on (src/lib/request-body.ts).
    "/_ref/((?!device-exporters/|connectors/[^/]+/manual-upload-(?:validation-preview|staged-artifact|draft-connection)$|connections/[^/]+/file-upload/[^/]+/chunk$).*)",
    "/neko",
    "/neko/:path*",
    "/owner/:path*",
    "/device",
    "/device/:path*",
    "/consent",
    "/consent/:path*",
    "/__pdpp/:path*",
    "/connectors",
    "/connectors/:path*",
  ],
};
