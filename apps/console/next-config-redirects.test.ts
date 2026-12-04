// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import nextConfig from "./next.config.mjs";

// Next's own matcher and destination builder, so the cases below follow what a
// real request does (regex params, sub-paths, query string) rather than a copy
// of it. `matchRule` above only models the plain `/:rest*` shape.
const nextRequire = createRequire(import.meta.url);
const { getPathMatch } = nextRequire("next/dist/shared/lib/router/utils/path-match") as {
  getPathMatch: (
    source: string,
    options: { removeUnnamedParams: boolean; sensitive: boolean; strict: boolean }
  ) => (pathname: string) => false | Record<string, string | string[]>;
};
const { prepareDestination } = nextRequire("next/dist/shared/lib/router/utils/prepare-destination") as {
  prepareDestination: (args: {
    appendParamsToQuery: boolean;
    destination: string;
    params: Record<string, string | string[]>;
    query: Record<string, string>;
  }) => { parsedDestination: { pathname: string; query: Record<string, string> } };
};

interface RedirectRule {
  destination: string;
  permanent?: boolean;
  source: string;
}

const TRAILING_SLASH_RE = /\/$/;

function matchRule(rule: RedirectRule, pathname: string): string | null {
  const { source, destination } = rule;

  if (source.endsWith("/:rest*")) {
    const prefix = source.slice(0, -"/:rest*".length);
    if (pathname === prefix) {
      return destination.replace("/:rest*", "").replace(":rest*", "") || "/";
    }
    if (pathname.startsWith(`${prefix}/`)) {
      const rest = pathname.slice(prefix.length + 1);
      return destination.replace(":rest*", rest).replace(TRAILING_SLASH_RE, "") || "/";
    }
    return null;
  }

  return pathname === source ? destination : null;
}

function resolve(redirects: RedirectRule[], pathname: string) {
  for (const rule of redirects) {
    const destination = matchRule(rule, pathname);
    if (destination !== null) {
      return { destination, permanent: rule.permanent === true };
    }
  }
  return null;
}

test("configured redirects resolve correctly", async () => {
  assert.ok(nextConfig.redirects, "next.config.mjs must declare redirects()");
  const redirects = await nextConfig.redirects();
  assert.equal(resolve(redirects, "/favicon.ico")?.destination, "/icon");
});

test("configured reference rewrites resolve correctly", async () => {
  assert.ok(nextConfig.rewrites, "next.config.mjs must declare rewrites()");
  const rewrites = await nextConfig.rewrites();
  assert.ok(Array.isArray(rewrites), "next.config.mjs rewrites() must return an array");
  assert.deepEqual(
    rewrites.map(({ source, destination }) => ({ destination, source })),
    [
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
    ]
  );
});

/** What Next does for a request: first redirect whose source matches wins; the query string is kept. */
function resolveLikeNext(redirects: RedirectRule[], url: string) {
  const { pathname, searchParams } = new URL(url, "http://console.test");
  const query = Object.fromEntries(searchParams);
  for (const rule of redirects) {
    const params = getPathMatch(rule.source, { removeUnnamedParams: true, sensitive: false, strict: true })(pathname);
    if (params) {
      const { parsedDestination } = prepareDestination({
        appendParamsToQuery: false,
        destination: rule.destination,
        params,
        query,
      });
      const search = new URLSearchParams(parsedDestination.query).toString();
      return { destination: `${parsedDestination.pathname}${search ? `?${search}` : ""}`, permanent: rule.permanent === true };
    }
  }
  return null;
}

test("old Apps and Activity page addresses redirect permanently to /apps and /activity", async () => {
  assert.ok(nextConfig.redirects, "next.config.mjs must declare redirects()");
  const redirects = await nextConfig.redirects();
  const cases: [string, string][] = [
    ["/grants", "/apps"],
    ["/grants/abc", "/apps/abc"],
    ["/grants/abc/technical", "/apps/abc/technical"],
    ["/grants/approvals/req-1", "/apps/approvals/req-1"],
    ["/grants/packages/pkg-1", "/apps/packages/pkg-1"],
    ["/grants/request", "/apps/request"],
    ["/grants/technical", "/apps/technical"],
    ["/grants/bootstrap", "/apps/bootstrap"],
    ["/audit", "/activity"],
    ["/audit/trace-1", "/activity/trace-1"],
    ["/audit/day", "/activity/day"],
    ["/audit/technical", "/activity/technical"],
  ];
  for (const [from, to] of cases) {
    assert.deepEqual(resolveLikeNext(redirects, from), { destination: to, permanent: true }, from);
  }
});

test("old Apps and Activity redirects keep the query string", async () => {
  assert.ok(nextConfig.redirects, "next.config.mjs must declare redirects()");
  const redirects = await nextConfig.redirects();
  assert.deepEqual(resolveLikeNext(redirects, "/grants?refused_request=req-1"), {
    destination: "/apps?refused_request=req-1",
    permanent: true,
  });
  assert.deepEqual(resolveLikeNext(redirects, "/grants/abc/technical?record=r1"), {
    destination: "/apps/abc/technical?record=r1",
    permanent: true,
  });
  assert.deepEqual(resolveLikeNext(redirects, "/audit?app=app-1"), {
    destination: "/activity?app=app-1",
    permanent: true,
  });
});

test("the grant-revoke protocol endpoint is not redirected, and unrelated addresses are untouched", async () => {
  assert.ok(nextConfig.redirects, "next.config.mjs must declare redirects()");
  const redirects = await nextConfig.redirects();
  // POST /grants/:grantId/revoke goes to the authorization server (proxy.ts). A
  // 308 would send that POST to /apps/:grantId/revoke, which is not served.
  assert.equal(resolveLikeNext(redirects, "/grants/grant-1/revoke"), null);
  for (const path of ["/apps", "/apps/abc", "/activity", "/activity/trace-1", "/grantsx", "/auditing", "/sources"]) {
    assert.equal(resolveLikeNext(redirects, path), null, path);
  }
});
