// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The sign-in limit through the console, the way a browser behind an HTTPS proxy reaches it. */

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { POST as postOwnerRoute } from "./app/owner/[...path]/route.ts";

const PASSWORD = "test-only-sign-in-limit-password";
const LIMITS = { max: 2, maxLocal: 6 };
const HOME = "198.51.100.20";
const VISITOR = "203.0.113.9";

async function startServerBehindConsole(t: TestContext): Promise<void> {
  // The reference server graph has top-level await, so the console loads it dynamically in tests.
  const reference = "../../../reference-implementation";
  const [{ startServer }, { closeTestServer }] = await Promise.all([
    import(`${reference}/server/index.ts`),
    import(`${reference}/test/helpers/close-test-server.ts`),
  ]);
  const server = await startServer({
    asPort: 0,
    dbPath: ":memory:",
    ownerAuthLoginRateLimit: LIMITS,
    ownerAuthPassword: PASSWORD,
    quiet: true,
    rsPort: 0,
  });
  const previousAsUrl = process.env.PDPP_AS_URL;
  process.env.PDPP_AS_URL = `http://localhost:${server.asPort}`;
  t.after(async () => {
    if (previousAsUrl === undefined) {
      delete process.env.PDPP_AS_URL;
    } else {
      process.env.PDPP_AS_URL = previousAsUrl;
    }
    await closeTestServer(server);
  });
}

function signIn(password: string, chain: string, cookie = ""): Promise<Response> {
  return postOwnerRoute(
    new Request("https://vault.example.com/owner/login", {
      body: JSON.stringify({ password }),
      headers: { accept: "application/json", "content-type": "application/json", "x-forwarded-for": chain, ...(cookie ? { cookie } : {}) },
      method: "POST",
    }),
    { params: Promise.resolve({ path: ["login"] }) }
  );
}

/** How many of `tries` wrong passwords are checked. */
async function checked(tries: number, chain: (n: number) => string): Promise<number> {
  let count = 0;
  for (let n = 0; n < tries; n += 1) {
    const { status } = await signIn(`wrong ${n}`, chain(n));
    assert.ok(status === 401 || status === 429, `unexpected ${status}`);
    count += status === 401 ? 1 : 0;
  }
  return count;
}

const isSignedIn = (response: Response) =>
  response.headers.getSetCookie().some((value) => value.startsWith("pdpp_owner_session="));

test("each visitor behind a proxy has an allowance", async (t) => {
  await startServerBehindConsole(t);
  assert.equal(await checked(12, () => VISITOR), LIMITS.max);
  assert.ok(isSignedIn(await signIn(PASSWORD, HOME)));
});

test("a visitor is counted by the address the nearest proxy added", async (t) => {
  await startServerBehindConsole(t);
  assert.equal(await checked(12, (n) => `198.51.100.${n}, ${VISITOR}`), LIMITS.max);
});

test("all visitors share a total, and a browser that signed in before has its own allowance", async (t) => {
  await startServerBehindConsole(t);
  const first = await signIn(PASSWORD, HOME);
  const cookie = first.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
  assert.equal(await checked(12, (n) => `203.0.113.${n}`), LIMITS.maxLocal);
  assert.equal((await signIn(PASSWORD, HOME)).status, 429);
  assert.ok(isSignedIn(await signIn(PASSWORD, HOME, cookie)));
});
