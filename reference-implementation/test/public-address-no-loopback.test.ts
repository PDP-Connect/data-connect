// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Someone reaching a DataConnect server through its public address is never
// handed a link to localhost or the server's internal bind address. The root
// landing page prints a console link only at an address known to serve that
// visitor, per layout: a desktop install's held public route, a composed
// deployment's configured PDPP_REFERENCE_ORIGIN, or loopback for a request
// proven to come from this device. Otherwise the link is left out. No Host
// header is trusted: the public origin comes from the reachability request
// context (metadata.ts heldRoutePublicOrigin), so a forged Host changes
// nothing.

import assert from "node:assert/strict";
import test from "node:test";

import { attachReachabilityRequestContext } from "../server/reachability-contract.ts";
import {
  resolveConsoleOriginForLanding,
  servedRootLandingIfBrowser,
} from "../server/reference-root-landing.ts";

interface FakeRequest {
  accepts: (types: string[]) => string | false;
  headers: { accept: string; cookie?: string; host?: string; "x-forwarded-host"?: string };
  query: Record<string, never>;
}

function landingRequest({
  host = "attacker.example",
  provenLocal = false,
  publishedOrigin = null,
  hosted = false,
  referenceOrigin = null,
}: {
  host?: string;
  provenLocal?: boolean;
  publishedOrigin?: string | null;
  hosted?: boolean;
  referenceOrigin?: string | null;
} = {}): FakeRequest {
  const req: FakeRequest = {
    accepts: (types) => (types.includes("html") ? "html" : false),
    headers: { accept: "text/html", host, "x-forwarded-host": host },
    query: {},
  };
  attachReachabilityRequestContext(req, {
    hosted,
    provenLocal,
    publishedOrigin,
    reachableFromOutside: !provenLocal,
    referenceOrigin,
  });
  return req;
}

function landingHtml(req: FakeRequest, env: NodeJS.ProcessEnv): string {
  let body: string | null = null;
  const handled = servedRootLandingIfBrowser(
    req,
    {
      send(b: string) {
        body = b;
      },
      setHeader() {
        /* intentionally empty */
      },
    },
    { env, providerName: "Test Provider", referenceRevision: "rev", role: "authorization_server" }
  );
  assert.equal(handled, true);
  assert.ok(body);
  return body;
}

const LOOPBACK_OR_BIND = /localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]/;

test("desktop held public route: console link is the held origin, not the loopback console or a forged Host", () => {
  const env = { CONSOLE_PUBLIC_URL: "http://127.0.0.1:7664" };
  const req = landingRequest({ publishedOrigin: "https://fixture.example" });
  assert.equal(resolveConsoleOriginForLanding({ env, req }), "https://fixture.example");
  const html = landingHtml(req, env);
  assert.ok(html.includes("https://fixture.example/"));
  assert.doesNotMatch(html, LOOPBACK_OR_BIND);
  assert.doesNotMatch(html, /attacker\.example/);
});

test("composed deployment: console link is the configured PDPP_REFERENCE_ORIGIN, whatever Host arrives", () => {
  const env = { PDPP_REFERENCE_ORIGIN: "https://vault.example.com" };
  const req = landingRequest({ hosted: true, referenceOrigin: "https://vault.example.com" });
  assert.equal(resolveConsoleOriginForLanding({ env, req }), "https://vault.example.com");
  const html = landingHtml(req, env);
  assert.ok(html.includes("https://vault.example.com/"));
  assert.doesNotMatch(html, LOOPBACK_OR_BIND);
  assert.doesNotMatch(html, /attacker\.example/);
});

test("composed deployment with only a loopback reference origin: a remote visitor gets no console link", () => {
  const env = { PDPP_REFERENCE_ORIGIN: "http://localhost:3002" };
  const req = landingRequest({ hosted: true, referenceOrigin: "http://localhost:3002" });
  assert.equal(resolveConsoleOriginForLanding({ env, req }), null);
  const html = landingHtml(req, env);
  assert.doesNotMatch(html, LOOPBACK_OR_BIND);
  assert.doesNotMatch(html, /Operator console/);
});

test("bare reference server: a remote visitor gets no console link and no guessed origin", () => {
  const req = landingRequest();
  assert.equal(resolveConsoleOriginForLanding({ env: {}, req }), null);
  const html = landingHtml(req, {});
  assert.doesNotMatch(html, LOOPBACK_OR_BIND);
  assert.doesNotMatch(html, /attacker\.example/);
  assert.doesNotMatch(html, /Operator console/);
});

test("bare reference server: a proven-local request still gets the loopback developer link", () => {
  const req = landingRequest({ host: "localhost:7662", provenLocal: true });
  assert.equal(resolveConsoleOriginForLanding({ env: {}, req }), "http://localhost:3002");
  assert.ok(landingHtml(req, {}).includes("http://localhost:3002/"));
});

test("desktop local request: a proven-local request gets the configured loopback console link", () => {
  const env = { CONSOLE_PUBLIC_URL: "http://127.0.0.1:7664" };
  const req = landingRequest({ host: "127.0.0.1:7662", provenLocal: true });
  assert.equal(resolveConsoleOriginForLanding({ env, req }), "http://127.0.0.1:7664");
  assert.ok(landingHtml(req, env).includes("http://127.0.0.1:7664/"));
});
