// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the login-attempt throttle in `owner-login-rate-limit.ts`.
 * Pure module, no HTTP server needed — see `owner-auth.test.ts` for the
 * end-to-end wiring test against `POST /owner/login`.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { createOwnerLoginRateLimiter, type OwnerLoginRateLimitRequest } from "../server/owner-login-rate-limit.ts";
import { CLIENT_ADDRESSES_HEADER } from "../server/request-locality.ts";

function remoteReq(ip = "203.0.113.7"): OwnerLoginRateLimitRequest {
  return { headers: { host: "owner.example-tunnel.dev" }, ip };
}

function localReq(ip = "127.0.0.1"): OwnerLoginRateLimitRequest {
  // `host` is deliberately NOT what makes this "local" -- classification is
  // by the connection's actual source IP (see owner-login-rate-limit.ts),
  // since `Host` is attacker-controlled on every incoming request. A
  // hostname is still included here to prove that: see the spoofed-Host
  // test below, which sends this same hostname from a remote IP and expects
  // it to be throttled at the strict ceiling anyway.
  return { headers: { host: "localhost:5180" }, ip };
}

test("owner login rate limit: remote caller is throttled after max attempts within the window", () => {
  const limiter = createOwnerLoginRateLimiter({ max: 3, maxLocal: 100, windowMs: 60_000 });
  const req = remoteReq();
  assert.equal(limiter.check(req), null, "attempt 1 allowed");
  assert.equal(limiter.check(req), null, "attempt 2 allowed");
  assert.equal(limiter.check(req), null, "attempt 3 allowed");
  const retryAfter = limiter.check(req);
  assert.ok(typeof retryAfter === "number" && retryAfter > 0, "attempt 4 is throttled with a positive Retry-After");
});

test("owner login rate limit: the block self-clears once the window elapses (never a permanent lockout)", async () => {
  const limiter = createOwnerLoginRateLimiter({ max: 1, maxLocal: 100, windowMs: 50 });
  const req = remoteReq();
  assert.equal(limiter.check(req), null, "first attempt allowed");
  assert.ok(limiter.check(req), "second attempt throttled");
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(limiter.check(req), null, "window elapsed — attempt allowed again with no operator action");
});

test("owner login rate limit: a correct password uses up no allowance, and gives back only its own attempt", () => {
  for (const request of [remoteReq(), localReq(), reported("198.51.100.10"), reported("")]) {
    const limiter = createOwnerLoginRateLimiter({ max: 3, maxLocal: 3, windowMs: 60_000 });
    const attempt = { signInName: "bea" };
    assert.equal(limiter.check(request, attempt), null, "a wrong password");
    for (let n = 0; n < 20; n += 1) {
      assert.equal(limiter.check(request, attempt), null, "a right password");
      limiter.recordSuccess(request, attempt);
    }
    assert.equal(limiter.check(request, attempt), null);
    assert.equal(limiter.check(request, attempt), null);
    assert.ok(limiter.check(request, attempt), "the wrong passwords still count");
  }
});

test("owner login rate limit: local/private-network callers get a looser threshold than remote callers", () => {
  const limiter = createOwnerLoginRateLimiter({ max: 2, maxLocal: 10, windowMs: 60_000 });
  const req = localReq();
  for (let i = 0; i < 10; i += 1) {
    assert.equal(limiter.check(req), null, `local attempt ${i + 1} allowed under maxLocal`);
  }
  assert.ok(limiter.check(req), "local caller is still eventually throttled, just at a higher ceiling");
});

test("owner login rate limit: distinguishes local from remote by actual source IP, never by the declared Host header", () => {
  const limiter = createOwnerLoginRateLimiter({ max: 1, maxLocal: 5, windowMs: 60_000 });
  const remoteIp = "198.51.100.9";
  const remote = remoteReq(remoteIp);
  // Same remote IP, but with a `localhost` Host header -- exactly what a
  // remote attacker over the public tunnel could send to try to qualify for
  // maxLocal. `Host` must be ignored for this classification: the request
  // is still throttled at the strict `max` ceiling because the connection's
  // real source IP is not a private-network address.
  const spoofedHost: OwnerLoginRateLimitRequest = { headers: { host: "localhost:5180" }, ip: remoteIp };
  assert.equal(limiter.check(remote), null, "remote attempt 1 allowed");
  assert.ok(
    limiter.check(spoofedHost),
    "a spoofed 'Host: localhost' header from a real remote IP does not grant the loose maxLocal ceiling"
  );
});

test("owner login rate limit: a genuinely local source IP gets maxLocal regardless of the declared Host header", () => {
  const limiter = createOwnerLoginRateLimiter({ max: 1, maxLocal: 5, windowMs: 60_000 });
  // Real loopback IP, but with a Host header that looks like a public
  // tunnel hostname -- classification must still follow the actual source
  // IP, not the declared Host, in both directions.
  const req: OwnerLoginRateLimitRequest = { headers: { host: "owner.example-tunnel.dev" }, ip: "127.0.0.1" };
  for (let i = 0; i < 5; i += 1) {
    assert.equal(limiter.check(req), null, `local-IP attempt ${i + 1} allowed under maxLocal`);
  }
  assert.ok(limiter.check(req), "local-IP caller is still eventually throttled, just at the looser ceiling");
});

test("owner login rate limit: different source IPs are tracked independently", () => {
  const limiter = createOwnerLoginRateLimiter({ max: 1, maxLocal: 100, windowMs: 60_000 });
  const attacker = remoteReq("198.51.100.1");
  const owner = remoteReq("198.51.100.2");
  assert.equal(limiter.check(attacker), null);
  assert.ok(limiter.check(attacker), "attacker IP throttled");
  assert.equal(limiter.check(owner), null, "a different remote IP is unaffected by another IP's throttle");
});

test("owner login rate limit: a visitor the console reports gets the remote limit", () => {
  const limiter = createOwnerLoginRateLimiter({ max: 1, maxLocal: 5, windowMs: 60_000 });
  const req: OwnerLoginRateLimitRequest = {
    headers: {
      host: "vault.example.com",
      [CLIENT_ADDRESSES_HEADER]: "198.51.100.10",
    },
    socket: { remoteAddress: "127.0.0.1" },
  };
  assert.equal(limiter.check(req), null);
  assert.ok(limiter.check(req), "a reported visitor is held to the strict remote ceiling");
});

test("owner login rate limit: visitors the console reports are counted separately", () => {
  const limiter = createOwnerLoginRateLimiter({ max: 1, maxLocal: 5, windowMs: 60_000 });
  const visitorA: OwnerLoginRateLimitRequest = {
    headers: {
      host: "vault.example.com",
      [CLIENT_ADDRESSES_HEADER]: "198.51.100.10",
    },
    socket: { remoteAddress: "127.0.0.1" },
  };
  const visitorB: OwnerLoginRateLimitRequest = {
    headers: {
      host: "vault.example.com",
      [CLIENT_ADDRESSES_HEADER]: "198.51.100.11",
    },
    socket: { remoteAddress: "127.0.0.1" },
  };
  assert.equal(limiter.check(visitorA), null);
  assert.ok(limiter.check(visitorA), "first visitor is throttled");
  assert.equal(limiter.check(visitorB), null, "second visitor has its own bucket");
});

test("owner login rate limit: spoofed forwarded IP from an untrusted peer is ignored", () => {
  const limiter = createOwnerLoginRateLimiter({ max: 1, maxLocal: 5, trustedProxies: "10.0.0.1", windowMs: 60_000 });
  const req: OwnerLoginRateLimitRequest = {
    headers: {
      host: "owner.example-tunnel.dev",
      "x-forwarded-for": "198.51.100.99",
    },
    socket: { remoteAddress: "127.0.0.1" },
  };
  for (let i = 0; i < 5; i += 1) {
    assert.equal(limiter.check(req), null, `untrusted loopback caller keeps local attempt ${i + 1}`);
  }
  assert.ok(limiter.check(req), "untrusted forwarded IP did not move the request into a spoofed remote bucket");
});

test("owner login rate limit: a report from an untrusted direct peer is ignored", () => {
  const limiter = createOwnerLoginRateLimiter({ max: 1, maxLocal: 5, windowMs: 60_000 });
  const req: OwnerLoginRateLimitRequest = {
    headers: {
      host: "vault.example.com",
      "x-forwarded-for": "198.51.100.99",
      [CLIENT_ADDRESSES_HEADER]: "198.51.100.10",
    },
    socket: { remoteAddress: "192.168.1.50" },
  };
  for (let i = 0; i < 5; i += 1) {
    assert.equal(limiter.check(req), null, `untrusted direct caller keeps local attempt ${i + 1}`);
  }
  assert.ok(limiter.check(req), "the report changed nothing");
});

test("owner login rate limit: forged public Host and forwarded headers from a direct peer do not rotate buckets", () => {
  const limiter = createOwnerLoginRateLimiter({ max: 1, maxLocal: 5, trustedProxies: "10.0.0.1", windowMs: 60_000 });
  const first: OwnerLoginRateLimitRequest = {
    headers: {
      host: "vault.example.com",
      "x-forwarded-for": "198.51.100.10",
      "x-forwarded-proto": "https",
    },
    socket: { remoteAddress: "127.0.0.1" },
  };
  const second: OwnerLoginRateLimitRequest = {
    headers: {
      host: "vault.example.com",
      "x-forwarded-for": "198.51.100.11",
      "x-forwarded-proto": "https",
    },
    socket: { remoteAddress: "127.0.0.1" },
  };
  for (let i = 0; i < 5; i += 1) {
    assert.equal(limiter.check(i % 2 === 0 ? first : second), null, `direct spoof attempt ${i + 1} stays local`);
  }
  assert.ok(limiter.check(first), "forged forwarded IPs from an untrusted direct peer share the real peer bucket");
});

test("owner login rate limit: trusted proxy forwarded IPs get separate remote buckets", () => {
  const limiter = createOwnerLoginRateLimiter({ max: 1, maxLocal: 5, trustedProxies: "10.0.0.1", windowMs: 60_000 });
  const visitorA: OwnerLoginRateLimitRequest = {
    headers: { host: "owner.example.com", "x-forwarded-for": "198.51.100.10" },
    socket: { remoteAddress: "10.0.0.1" },
  };
  const visitorB: OwnerLoginRateLimitRequest = {
    headers: { host: "owner.example.com", "x-forwarded-for": "198.51.100.11" },
    socket: { remoteAddress: "10.0.0.1" },
  };
  assert.equal(limiter.check(visitorA), null);
  assert.ok(limiter.check(visitorA), "first trusted-proxy visitor is throttled");
  assert.equal(limiter.check(visitorB), null, "second trusted-proxy visitor has its own bucket");
});

test("owner login rate limit: visitors who connect without a proxy share a total", () => {
  const limiter = createOwnerLoginRateLimiter(LIMITS);
  assert.equal(allowed(limiter, 50, (n) => remoteReq(`198.51.100.${n}`)), LIMITS.maxLocal);
  assert.equal(limiter.check(localReq()), null, "this computer has its own total");
  const knownBrowser = { browserRevision: "1", id: "b", subjectId: "a" };
  assert.equal(limiter.check(remoteReq("203.0.113.9"), { knownBrowser }), null, "and so does a known browser");
});

test("owner login rate limit: an inner address in a chain never stands for one visitor", () => {
  for (const inner of ["10.0.0.7", "100.64.0.7", "169.254.0.7", "172.16.0.7", "192.168.0.7", "127.0.0.7", "fd00::7", "fe80::7"]) {
    const limiter = createOwnerLoginRateLimiter(LIMITS);
    assert.equal(allowed(limiter, 50, () => reported(`198.51.100.10, ${inner}`)), LIMITS.maxLocal, inner);
  }
});

test("owner login rate limit: falls back to socket/connection remoteAddress when req.ip is absent", () => {
  const limiter = createOwnerLoginRateLimiter({ max: 1, maxLocal: 100, windowMs: 60_000 });
  const req: OwnerLoginRateLimitRequest = {
    headers: { host: "owner.example-tunnel.dev" },
    socket: { remoteAddress: "203.0.113.55" },
  };
  assert.equal(limiter.check(req), null);
  assert.ok(limiter.check(req), "second attempt from the same socket-derived key is throttled");
});

test("owner login rate limit: attempts at one sign-in name are throttled across addresses, until the password changes", () => {
  const limiter = createOwnerLoginRateLimiter({ max: 2, maxLocal: 100, windowMs: 60_000 });
  assert.equal(limiter.check(remoteReq("203.0.113.1"), { signInName: "Bea" }), null);
  assert.equal(limiter.check(remoteReq("203.0.113.2"), { signInName: "bea" }), null);
  const throttled = limiter.check(remoteReq("203.0.113.3"), { signInName: " BEA " });
  assert.ok(typeof throttled === "number" && throttled > 0, "a third address hits the wall for that name");
  assert.equal(limiter.check(remoteReq("203.0.113.4"), { signInName: "someone-else" }), null, "another name is unaffected");
  assert.equal(limiter.check(remoteReq("203.0.113.5"), { signInName: "bea", signInRevision: "next" }), null);
});

test("owner login rate limit: the name limit holds for a caller on the local network too", () => {
  const limiter = createOwnerLoginRateLimiter({ max: 2, maxLocal: 100, windowMs: 60_000 });
  assert.equal(limiter.check(localReq(), { signInName: "bea" }), null);
  assert.equal(limiter.check(localReq(), { signInName: "bea" }), null);
  assert.ok(limiter.check(localReq(), { signInName: "bea" }), "the address allowance is large, the name's is not");
  assert.equal(limiter.check(localReq(), { signInName: "ada" }), null);
});

/** A request the console passed on, with the chain of addresses it received. */
function reported(chain: string, peer = "127.0.0.1"): OwnerLoginRateLimitRequest {
  return { headers: { host: "vault.example.com", [CLIENT_ADDRESSES_HEADER]: chain }, socket: { remoteAddress: peer } };
}

const LIMITS = { max: 2, maxLocal: 6, windowMs: 60_000 };

/** How many of `tries` attempts are let through. */
function allowed(limiter: ReturnType<typeof createOwnerLoginRateLimiter>, tries: number, request: (n: number) => OwnerLoginRateLimitRequest): number {
  return Array.from({ length: tries }, (_, n) => limiter.check(request(n))).filter((wait) => wait === null).length;
}

test("owner login rate limit: each reported visitor has an allowance", () => {
  const limiter = createOwnerLoginRateLimiter(LIMITS);
  assert.equal(allowed(limiter, 50, () => reported("198.51.100.10")), LIMITS.max);
  assert.equal(limiter.check(reported("198.51.100.11")), null);
});

test("owner login rate limit: a visitor is counted by the address the nearest proxy added", () => {
  const limiter = createOwnerLoginRateLimiter(LIMITS);
  assert.equal(allowed(limiter, 50, (n) => reported(`203.0.113.${n}, 198.51.100.10`)), LIMITS.max);
  assert.equal(limiter.check(reported("203.0.113.1, 198.51.100.11")), null);
});

test("owner login rate limit: the total holds for every kind of reported chain", () => {
  const chains: ((n: number) => string)[] = [
    (n) => `198.51.100.${n}`,
    (n) => `2001:db8:${n.toString(16)}::1`,
    (n) => `10.0.0.${n}`,
    (n) => `100.64.0.${n}`,
    (n) => `not-an-address-${n}`,
    (n) => `198.51.100.${n}, `,
    () => "",
  ];
  for (const chain of chains) {
    const limiter = createOwnerLoginRateLimiter(LIMITS);
    assert.equal(allowed(limiter, 50, (n) => reported(chain(n))), LIMITS.maxLocal, chain(1));
  }
  const mixed = createOwnerLoginRateLimiter(LIMITS);
  assert.equal(allowed(mixed, 70, (n) => reported(chains[n % chains.length]?.(n) ?? "")), LIMITS.maxLocal);
});

test("owner login rate limit: several proxies in a row, with the inner ones listed as trusted", () => {
  const limiter = createOwnerLoginRateLimiter({ ...LIMITS, trustedProxies: "127.0.0.1,::1,192.0.2.0/24,10.0.0.0/8" });
  const through = (n: number, visitor: string) => reported(`203.0.113.${n}, ${visitor}, 192.0.2.${n}, 10.0.0.2`);
  assert.equal(allowed(limiter, 50, (n) => through(n, "198.51.100.10")), LIMITS.max);
  assert.equal(limiter.check(through(1, "198.51.100.11")), null);
});

test("owner login rate limit: with the app's own address listed, visitors of a host that adds it last are counted separately", () => {
  const limiter = createOwnerLoginRateLimiter({ max: 2, trustedProxies: "127.0.0.1,::1,198.51.100.7,2001:db8:1::7" });
  for (const app of ["198.51.100.7", "2001:db8:1::7"]) {
    assert.equal(allowed(limiter, 5, () => reported(`203.0.113.1, ${app}`)), app.includes(":") ? 0 : 2, "one visitor, whichever address they used");
  }
  assert.equal(allowed(limiter, 5, () => reported("203.0.113.2, 198.51.100.7")), 2, "another visitor");
});

test("owner login rate limit: a trusted peer's own chain is read from the end", () => {
  const limiter = createOwnerLoginRateLimiter({ ...LIMITS, trustedProxies: "10.0.0.1" });
  const request = (n: number, visitor: string): OwnerLoginRateLimitRequest => ({
    headers: { "x-forwarded-for": `203.0.113.${n}, ${visitor}` },
    socket: { remoteAddress: "10.0.0.1" },
  });
  assert.equal(allowed(limiter, 50, (n) => request(n, "198.51.100.10")), LIMITS.max);
  assert.equal(limiter.check(request(1, "198.51.100.11")), null);
});

test("owner login rate limit: an IPv6 /64 is one visitor", () => {
  const limiter = createOwnerLoginRateLimiter(LIMITS);
  assert.equal(allowed(limiter, 50, (n) => reported(`2001:db8:1:2:${n.toString(16)}::${n + 1}`)), LIMITS.max);
  assert.ok(limiter.check(reported("[2001:DB8:1:2::9]:443")), "written another way, still the same visitor");
  assert.equal(limiter.check(reported("2001:db8:1:3::1")), null, "the next network is another visitor");
});

test("owner login rate limit: a browser that signed in before keeps its own allowance", () => {
  const limiter = createOwnerLoginRateLimiter(LIMITS);
  const signInName = "bea";
  const knownBrowser = { browserRevision: "1", id: "browser-1", subjectId: "bea-id" };
  // The visitor's, the name's and the total allowance are used up.
  assert.equal(allowed(limiter, 50, (n) => reported(`198.51.100.${n}`)), LIMITS.maxLocal);
  assert.ok(limiter.check(reported("198.51.100.200"), { signInName }));

  assert.equal(limiter.check(reported("198.51.100.200"), { knownBrowser, signInName }), null);
  assert.equal(limiter.check(reported("198.51.100.200"), { knownBrowser, signInName }), null);
  assert.ok(limiter.check(reported("198.51.100.200"), { knownBrowser, signInName }), "its own allowance has an end");
  limiter.recordSuccess(reported("198.51.100.200"), { knownBrowser, signInName });
  assert.equal(limiter.check(reported("198.51.100.200"), { knownBrowser, signInName }), null);
});

test("owner login rate limit: one person's browsers together stay within the local total", () => {
  const limiter = createOwnerLoginRateLimiter(LIMITS);
  allowed(limiter, 50, () => reported(""));
  const tries = Array.from({ length: 50 }, (_, n) => limiter.check(reported(""), { knownBrowser: { browserRevision: "1", id: `b${n}`, subjectId: "a" } }));
  assert.equal(tries.filter((wait) => wait === null).length, LIMITS.maxLocal);
  assert.equal(limiter.check(reported(""), { knownBrowser: { browserRevision: "1", id: "c", subjectId: "c" } }), null, "another person is unaffected");
  assert.equal(limiter.check(reported(""), { knownBrowser: { browserRevision: "2", id: "d", subjectId: "a" } }), null, "nor is a browser marked after the earlier marks ended");
});

test("owner login rate limit: a right password gives back one attempt of a total shared with other visitors", () => {
  const limiter = createOwnerLoginRateLimiter(LIMITS);
  assert.equal(allowed(limiter, LIMITS.maxLocal, (n) => reported(`198.51.100.${n}`)), LIMITS.maxLocal);
  limiter.recordSuccess(reported("198.51.100.0"));
  assert.equal(allowed(limiter, 50, (n) => reported(`203.0.113.${n}`)), 1);
});

test("owner login rate limit: the number of counters is bounded, and a known browser still gets its own", () => {
  const limiter = createOwnerLoginRateLimiter({ max: 1, maxLocal: 1_000_000, windowMs: 60_000 });
  for (let n = 0; n < 12_000; n += 1) {
    limiter.check(localReq(), { signInName: `made-up-${n}` });
  }
  const { trackedKeys } = limiter;
  assert.ok(trackedKeys() <= 10_001, `${trackedKeys()} counters`);
  assert.equal(limiter.check(localReq(), { knownBrowser: { browserRevision: "1", id: "b", subjectId: "a" } }), null);
  assert.ok(limiter.check(localReq(), { knownBrowser: { browserRevision: "1", id: "b", subjectId: "a" }, signInName: "made-up-1" }));
});
