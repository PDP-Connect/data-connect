// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { CONSOLE_BEARER_PROOF_HEADER } from "pdpp-reference-implementation/reference-local-defaults";
import { POST as postOwner } from "./owner/[...path]/route.ts";
import { buildProxyHeaders, proxyReferenceRequest } from "./reference-proxy.ts";

const UNREACHABLE_AS = "http://127.0.0.1:1";
const STARTUP_RETRY_COPY = /This page will retry automatically/;
const ACTIVE_TUNNEL_PROVIDER_ENV = "PDPP_ACTIVE_TUNNEL_PROVIDER";
const PRIVATE_TUNNEL_CLIENT_IP_HEADER = "x-pdpp-owner-login-tunnel-client-ip";

function withActiveTunnelProvider(t: { after: (fn: () => void) => void }, provider: string | null): void {
  const previous = process.env[ACTIVE_TUNNEL_PROVIDER_ENV];
  if (provider === null) {
    delete process.env[ACTIVE_TUNNEL_PROVIDER_ENV];
  } else {
    process.env[ACTIVE_TUNNEL_PROVIDER_ENV] = provider;
  }
  t.after(() => {
    if (previous === undefined) {
      delete process.env[ACTIVE_TUNNEL_PROVIDER_ENV];
    } else {
      process.env[ACTIVE_TUNNEL_PROVIDER_ENV] = previous;
    }
  });
}

test("the console distinguishes reference startup from a failed service", async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "pdpp-reference-proxy-"));
  const readyFile = path.join(directory, "ready");
  const startFile = path.join(directory, "start");
  const previousAsUrl = process.env.PDPP_AS_URL;
  const previousReadyFile = process.env.PDPP_REFERENCE_READY_FILE;
  const previousStartFile = process.env.PDPP_REFERENCE_START_FILE;
  process.env.PDPP_AS_URL = UNREACHABLE_AS;
  process.env.PDPP_REFERENCE_READY_FILE = readyFile;
  process.env.PDPP_REFERENCE_START_FILE = startFile;
  writeFileSync(startFile, JSON.stringify({ attempt: "attempt-1", started_at: new Date().toISOString() }));
  t.after(() => {
    if (previousAsUrl === undefined) {
      delete process.env.PDPP_AS_URL;
    } else {
      process.env.PDPP_AS_URL = previousAsUrl;
    }
    if (previousReadyFile === undefined) {
      delete process.env.PDPP_REFERENCE_READY_FILE;
    } else {
      process.env.PDPP_REFERENCE_READY_FILE = previousReadyFile;
    }
    if (previousStartFile === undefined) {
      delete process.env.PDPP_REFERENCE_START_FILE;
    } else {
      process.env.PDPP_REFERENCE_START_FILE = previousStartFile;
    }
    try {
      unlinkSync(readyFile);
    } catch {
      // The marker is absent on the first half of the test.
    }
  });

  const browserRequest = new Request("http://console.test/owner/login", {
    headers: { accept: "text/html" },
  });
  const starting = await proxyReferenceRequest(browserRequest, "as", ["owner"]);
  assert.equal(starting.status, 503);
  assert.equal(starting.headers.get("retry-after"), "2");
  assert.match(await starting.text(), STARTUP_RETRY_COPY);

  writeFileSync(readyFile, JSON.stringify({ attempt: "attempt-1" }));
  const failed = await proxyReferenceRequest(browserRequest, "as", ["owner"]);
  assert.equal(failed.status, 502);
  const body = (await failed.json()) as { error?: { code?: unknown; detail?: unknown; message?: unknown } };
  assert.equal(body.error?.code, "reference_unreachable");
  assert.equal(typeof body.error?.detail, "string");
  assert.equal(body.error?.message, "Cannot reach PDPP AS service.");
});

test("ordinary shell sign-out forwards the form and both clear cookies", async (t) => {
  const previousAsUrl = process.env.PDPP_AS_URL;
  process.env.PDPP_AS_URL = "http://127.0.0.1:18437";
  t.after(() => {
    if (previousAsUrl === undefined) delete process.env.PDPP_AS_URL;
    else process.env.PDPP_AS_URL = previousAsUrl;
  });
  const cookie = "pdpp_owner_session=synthetic-session; pdpp_owner_csrf=synthetic-token";
  const clearedCookies = ["pdpp_owner_session=; Path=/; Max-Age=0", "pdpp_owner_csrf=; Path=/; Max-Age=0"];
  const forward = t.mock.method(globalThis, "fetch", async (url: URL, request: RequestInit) => {
    assert.equal(url.href, "http://127.0.0.1:18437/owner/logout");
    assert.equal(request.method, "POST");
    assert.equal(request.redirect, "manual");
    const headers = new Headers(request.headers);
    assert.equal(headers.get("accept"), "text/html");
    assert.equal(headers.get("cookie"), cookie);
    assert.equal(new TextDecoder().decode(request.body as ArrayBuffer), "_csrf=synthetic-token");
    const responseHeaders = new Headers({ Location: "/owner/login" });
    for (const clearedCookie of clearedCookies) responseHeaders.append("Set-Cookie", clearedCookie);
    return new Response(null, { headers: responseHeaders, status: 302 });
  });

  const response = await postOwner(new Request("https://console.test/owner/logout", {
    body: new URLSearchParams({ _csrf: "synthetic-token" }),
    headers: { Accept: "text/html", Cookie: cookie },
    method: "POST",
  }), { params: Promise.resolve({ path: ["logout"] }) });
  assert.equal(forward.mock.callCount(), 1);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "/owner/login");
  assert.deepEqual(response.headers.getSetCookie(), clearedCookies);
});

test("the proxy's startup page says why a large store makes Starting long, escaped, only while the note exists", async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "pdpp-reference-proxy-"));
  const startFile = path.join(directory, "start");
  const preparingFile = path.join(directory, "preparing");
  const names = ["PDPP_AS_URL", "PDPP_REFERENCE_READY_FILE", "PDPP_REFERENCE_START_FILE", "PDPP_REFERENCE_PREPARING_FILE"] as const;
  const previous = names.map((name) => process.env[name]);
  process.env.PDPP_AS_URL = UNREACHABLE_AS;
  process.env.PDPP_REFERENCE_READY_FILE = path.join(directory, "ready");
  process.env.PDPP_REFERENCE_START_FILE = startFile;
  process.env.PDPP_REFERENCE_PREPARING_FILE = preparingFile;
  writeFileSync(startFile, JSON.stringify({ attempt: "attempt-1", started_at: new Date().toISOString() }));
  t.after(() => {
    names.forEach((name, index) => {
      const value = previous[index];
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    });
  });
  const request = new Request("http://console.test/owner/login", { headers: { accept: "text/html" } });
  const sentence = "Preparing your records. This happens once and can take a minute.";
  const without = await (await proxyReferenceRequest(request, "as", ["owner"])).text();
  assert.doesNotMatch(without, /Preparing your records/);
  writeFileSync(preparingFile, `${sentence}\n`);
  const withNote = await (await proxyReferenceRequest(request, "as", ["owner"])).text();
  assert.ok(withNote.includes(`<p>${sentence}</p>`), withNote);
  writeFileSync(preparingFile, "<script>alert(1)</script>");
  const escaped = await (await proxyReferenceRequest(request, "as", ["owner"])).text();
  assert.doesNotMatch(escaped, /<script>alert/);
});

test("owner login proxy stamps Cloudflare CF-Connecting-IP for the private limiter marker", (t) => {
  withActiveTunnelProvider(t, "cloudflare_tunnel");
  const headers = buildProxyHeaders(
    new Request("https://vault.example.com/owner/login", {
      headers: {
        "cf-connecting-ip": "198.51.100.10",
        host: "vault.example.com",
        "x-forwarded-for": "203.0.113.200",
      },
      method: "POST",
    }),
    new URL("https://vault.example.com/owner/login"),
    ["owner", "login"]
  );
  assert.equal(headers.get(PRIVATE_TUNNEL_CLIENT_IP_HEADER), "198.51.100.10");
});

test("owner login proxy strips caller-supplied private marker without Cloudflare CF-Connecting-IP", (t) => {
  withActiveTunnelProvider(t, "cloudflare_tunnel");
  const headers = buildProxyHeaders(
    new Request("https://vault.example.com/owner/login", {
      headers: {
        host: "vault.example.com",
        [PRIVATE_TUNNEL_CLIENT_IP_HEADER]: "198.51.100.10",
        "x-forwarded-for": "198.51.100.11",
      },
      method: "POST",
    }),
    new URL("https://vault.example.com/owner/login"),
    ["owner", "login"]
  );
  assert.equal(headers.get(PRIVATE_TUNNEL_CLIENT_IP_HEADER), null);
});

test("owner login proxy uses ngrok's last X-Forwarded-For entry for the private limiter marker", (t) => {
  withActiveTunnelProvider(t, "ngrok");
  const headers = buildProxyHeaders(
    new Request("https://vault.ngrok-free.app/owner/login", {
      headers: {
        host: "vault.ngrok-free.app",
        "x-forwarded-for": "198.51.100.10, 203.0.113.200",
      },
      method: "POST",
    }),
    new URL("https://vault.ngrok-free.app/owner/login"),
    ["owner", "login"]
  );
  assert.equal(headers.get(PRIVATE_TUNNEL_CLIENT_IP_HEADER), "203.0.113.200");
});

test("owner login proxy ignores invalid ngrok X-Forwarded-For values", (t) => {
  withActiveTunnelProvider(t, "ngrok");
  const headers = buildProxyHeaders(
    new Request("https://vault.ngrok-free.app/owner/login", {
      headers: {
        host: "vault.ngrok-free.app",
        "x-forwarded-for": "198.51.100.10, not-an-ip",
      },
      method: "POST",
    }),
    new URL("https://vault.ngrok-free.app/owner/login"),
    ["owner", "login"]
  );
  assert.equal(headers.get(PRIVATE_TUNNEL_CLIENT_IP_HEADER), null);
});

test("owner login proxy ignores missing provider client-IP headers", (t) => {
  withActiveTunnelProvider(t, "cloudflare_tunnel");
  const headers = buildProxyHeaders(
    new Request("https://vault.example.com/owner/login", {
      headers: { host: "vault.example.com" },
      method: "POST",
    }),
    new URL("https://vault.example.com/owner/login"),
    ["owner", "login"]
  );
  assert.equal(headers.get(PRIVATE_TUNNEL_CLIENT_IP_HEADER), null);
});

test("owner login proxy stamps private limiter markers only on the owner login route", (t) => {
  withActiveTunnelProvider(t, "ngrok");
  const headers = buildProxyHeaders(
    new Request("https://vault.ngrok-free.app/v1/connectors", {
      headers: {
        host: "vault.ngrok-free.app",
        "x-forwarded-for": "198.51.100.10, 203.0.113.200",
      },
    }),
    new URL("https://vault.ngrok-free.app/v1/connectors"),
    ["v1", "connectors"]
  );
  assert.equal(headers.get(PRIVATE_TUNNEL_CLIENT_IP_HEADER), null);
});

test("the public proxy does not forward an internal console bearer proof", () => {
  const url = new URL("https://console.test/oauth/owner_bearer");
  const request = new Request(url, { headers: { [CONSOLE_BEARER_PROOF_HEADER]: "fixture" }, method: "POST" });
  assert.equal(buildProxyHeaders(request, url).has(CONSOLE_BEARER_PROOF_HEADER), false);
});
