// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { format } from "node:url";
import nextConfig from "./next.config.mjs";
import { normalizeDashboardReturnTo } from "./src/app/(console)/lib/return-to.ts";

// Next's own matcher and destination builder, so the cases below follow what a
// real request does (regex params, sub-paths, query string) rather than a copy
// of it.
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
    query: Query;
  }) => { parsedDestination: { pathname: string; query: Query } };
};

type Query = Record<string, string | string[] | undefined>;
const { searchParamsToUrlQuery } = nextRequire("next/dist/shared/lib/router/utils/querystring") as {
  searchParamsToUrlQuery: (params: URLSearchParams) => Query;
};
const { addRequestMeta } = nextRequire("next/dist/server/request-meta") as {
  addRequestMeta: (request: object, key: "initQuery", value: Query) => void;
};
const { stringifyQuery } = nextRequire("next/dist/server/server-route-utils") as {
  stringifyQuery: (request: object, query: Query) => string;
};

interface RedirectRule {
  destination: string;
  permanent?: boolean;
  source: string;
}

test("configured redirects resolve correctly", async () => {
  assert.ok(nextConfig.redirects, "next.config.mjs must declare redirects()");
  const redirects = await nextConfig.redirects();
  assert.equal(resolveLikeNext(redirects, "/favicon.ico")?.destination, "/icon");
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
  const query = searchParamsToUrlQuery(searchParams);
  const request = {};
  addRequestMeta(request, "initQuery", query);
  for (const rule of redirects) {
    const params = getPathMatch(rule.source, { removeUnnamedParams: true, sensitive: false, strict: true })(pathname);
    if (params) {
      const { parsedDestination } = prepareDestination({
        appendParamsToQuery: false,
        destination: rule.destination,
        params,
        query,
      });
      const search = stringifyQuery(request, parsedDestination.query);
      return {
        destination: format({ pathname: parsedDestination.pathname, search }),
        permanent: rule.permanent === true,
      };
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
    ["/grants/packages/pkg-1", "/apps/grant-packages/pkg-1"],
    ["/grants/request", "/apps/request"],
    ["/grants/technical", "/apps/technical"],
    ["/grants/bootstrap", "/server-checks/access-for-scripts-and-tools"],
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

test("only the one-segment grant revoke address is the protocol endpoint; longer addresses ending in revoke still redirect", async () => {
  assert.ok(nextConfig.redirects, "next.config.mjs must declare redirects()");
  const redirects = await nextConfig.redirects();
  assert.equal(resolveLikeNext(redirects, "/grants/a/b/revoke")?.destination, "/apps/a/b/revoke");
  assert.equal(resolveLikeNext(redirects, "/grants/packages/pkg-1/revoke")?.destination, "/apps/grant-packages/pkg-1/revoke");
  assert.equal(resolveLikeNext(redirects, "/grants/approvals/revoke/more")?.destination, "/apps/approvals/revoke/more");
  assert.equal(resolveLikeNext(redirects, "/grants/grant-1/revoke"), null);
});

test("the grant-revoke protocol endpoint is not redirected, and unrelated addresses are untouched", async () => {
  assert.ok(nextConfig.redirects, "next.config.mjs must declare redirects()");
  const redirects = await nextConfig.redirects();
  // POST /grants/:grantId/revoke goes to the authorization server (proxy.ts). A
  // 308 would send that POST to /apps/:grantId/revoke, which is not served.
  for (const path of [
    "/grants/grant-1/revoke",
    "/grants/packages/revoke",
    "/connect/browser-session/fixture/launch/recover",
    "/connect/browser-session/fixture/launch/start",
    "/connect/browser-session/fixture/start",
    "/connect/provider-auth/fixture/start",
    "/connect/browser-session/fixture",
    "/connect/browser-session/fixture/launch",
    "/connect/manual-upload/fixture",
    "/connect/provider-auth/fixture",
    "/connect/static-secret/fixture",
    "/connect/static-secret/fixture/status/connection-1",
    "/connect/status/connection-1",
    "/v1/event-subscriptions",
    "/_ref/event-subscriptions/sub-1",
    "/_ref/syncs",
    "/_ref/deployment",
    "/device-exporters",
    "/stream-playground",
    "/apps/request",
  ]) {
    assert.equal(resolveLikeNext(redirects, path), null, path);
  }
  for (const path of ["/apps", "/apps/abc", "/activity", "/activity/trace-1", "/grantsx", "/auditing"]) {
    assert.equal(resolveLikeNext(redirects, path), null, path);
  }
});

test("renamed Console pages and existing aliases redirect directly to the new page", async () => {
  assert.ok(nextConfig.redirects, "next.config.mjs must declare redirects()");
  const redirects = await nextConfig.redirects();
  const cases = [
    ["/syncs", "/sync-history"],
    ["/syncs/run-1/technical", "/sync-history/run-1/technical"],
    ["/sources", "/data-sources"],
    ["/sources/add/steam", "/data-sources/add/steam"],
    ["/sources/deployment", "/server-checks"],
    ["/sources/schedules", "/schedules"],
    ["/sources/stream-playground", "/stream-playground"],
    ["/connect", "/connect-an-app"],
    ["/connect/technical", "/connect-an-app/technical"],
    ["/deployment", "/server-checks"],
    ["/deployment/technical", "/server-checks/technical"],
    ["/deployment/tokens", "/server-checks/access-for-scripts-and-tools"],
    ["/deployment/tokens/technical", "/server-checks/access-for-scripts-and-tools/technical"],
    ["/deployment/provider-apps", "/server-checks/sign-in-apps-for-data-sources"],
    ["/event-subscriptions", "/webhooks"],
    ["/event-subscriptions/sub-1", "/webhooks/sub-1"],
    ["/settings/packages", "/settings/data-source-updates"],
    ["/settings/sign-in", "/settings/password-and-sign-in"],
    ["/settings/developers", "/settings/for-developers"],
    ["/apps/packages", "/apps/grant-packages"],
    ["/apps/packages/pkg-1", "/apps/grant-packages/pkg-1"],
    ["/grants/packages", "/apps/grant-packages"],
    ["/apps/bootstrap", "/server-checks/access-for-scripts-and-tools"],
  ] as const;
  for (const [from, to] of cases) {
    assert.deepEqual(resolveLikeNext(redirects, from), { destination: to, permanent: true }, from);
    assert.equal(resolveLikeNext(redirects, to), null, to);
  }
});

test("the Next destination keeps escaped paths, repeated values and empty filters", async () => {
  assert.ok(nextConfig.redirects, "next.config.mjs must declare redirects()");
  const redirects = await nextConfig.redirects();
  const suffix = "?state=a%2Fb&tag=x&tag=y&label=a%20b&plus=%2B&empty=";
  const result = resolveLikeNext(redirects, `/sources/fixture/owned_games/key%2Fpart%3A1${suffix}`);
  assert.deepEqual(result, {
    destination: `/data-sources/fixture/owned_games/key%2Fpart%3A1${suffix}`,
    permanent: true,
  });
  const { searchParams } = new URL(result.destination, "http://console.test");
  assert.deepEqual(
    [...searchParams],
    [
      ["state", "a/b"],
      ["tag", "x"],
      ["tag", "y"],
      ["label", "a b"],
      ["plus", "+"],
      ["empty", ""],
    ]
  );
  for (const [from, to] of [
    ["/deployment/tokens/technical", "/server-checks/access-for-scripts-and-tools/technical"],
    ["/grants/bootstrap", "/server-checks/access-for-scripts-and-tools"],
  ] as const) {
    assert.deepEqual(resolveLikeNext(redirects, from + suffix), {
      destination: to + suffix,
      permanent: true,
    });
  }
});

test("renamed Settings pages keep filters through owner sign-in", () => {
  for (const path of [
    "/settings/data-source-updates",
    "/settings/password-and-sign-in",
    "/settings/for-developers",
    "/settings/packages",
    "/settings/sign-in",
    "/settings/developers",
    "/connect/status/connection-1",
  ]) {
    const returnTo = `${path}?tag=a&tag=b`;
    assert.equal(normalizeDashboardReturnTo(returnTo), returnTo);
  }
});
