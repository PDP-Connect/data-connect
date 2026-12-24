// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The cookies a sign-in through the console sets, for each address a server can be opened on. */

import assert from "node:assert/strict";
import test from "node:test";
import { POST as postOwnerRoute } from "./app/owner/[...path]/route.ts";

const PASSWORD = "test-only-sign-in-cookies-password";
const PUBLIC = "https://vault.example.com";
const HOME_NETWORK = "http://192.168.1.5:7662";

async function signInCookies(url: string, headers: Record<string, string>): Promise<string[]> {
  const response = await postOwnerRoute(
    new Request(`${url}/owner/login`, {
      body: JSON.stringify({ password: PASSWORD }),
      headers: { accept: "application/json", "content-type": "application/json", host: new URL(url).host, ...headers },
      method: "POST",
    }),
    { params: Promise.resolve({ path: ["login"] }) }
  );
  const cookies = response.headers.getSetCookie();
  assert.ok(cookies.some((value) => value.startsWith("pdpp_owner_session=")), `signed in at ${url} (${response.status})`);
  return cookies;
}

for (const bindHost of ["127.0.0.1", "0.0.0.0"]) {
  // The server refuses to listen on 0.0.0.0 with a localhost address.
  for (const referenceOrigin of [PUBLIC, HOME_NETWORK, ...(bindHost === "0.0.0.0" ? [] : ["http://localhost:7662"])]) {
    test(`listening on ${bindHost} with the address ${referenceOrigin}`, async (t) => {
      // The reference server graph has top-level await, so the console loads it dynamically in tests.
      const reference = "../../../reference-implementation";
      const [{ startServer }, { parseReachabilityContract }, { closeTestServer }] = await Promise.all([
        import(`${reference}/server/index.ts`),
        import(`${reference}/server/reachability-contract.ts`),
        import(`${reference}/test/helpers/close-test-server.ts`),
      ]);
      const server = await startServer({
        asPort: 0,
        dbPath: ":memory:",
        ownerAuthPassword: PASSWORD,
        quiet: true,
        reachabilityContract: parseReachabilityContract({
          bindHost,
          referenceOrigin,
          trustedHosts: "localhost,127.0.0.1,vault.example.com,192.168.1.5",
        }),
        rsPort: 0,
      });
      const previousAsUrl = process.env.PDPP_AS_URL;
      process.env.PDPP_AS_URL = `http://127.0.0.1:${server.asPort}`;
      t.after(async () => {
        if (previousAsUrl === undefined) {
          delete process.env.PDPP_AS_URL;
        } else {
          process.env.PDPP_AS_URL = previousAsUrl;
        }
        await closeTestServer(server);
      });

      const isSecure = (cookie: string) => cookie.split("; ").includes("Secure");
      // The proxy ends HTTPS, so the console itself always sees plain http.
      const behindProxy = "http://vault.example.com";
      const https: Record<string, string>[] = [{ "x-forwarded-proto": "https" }, ...(referenceOrigin === PUBLIC ? [{}] : [])];
      for (const headers of https) {
        for (const cookie of await signInCookies(behindProxy, headers)) {
          assert.ok(isSecure(cookie), `over HTTPS ${JSON.stringify(headers)}: ${cookie}`);
        }
      }
      for (const url of ["http://localhost:7662", HOME_NETWORK, "http://vault.example.com:7662"]) {
        for (const cookie of await signInCookies(url, {})) {
          assert.ok(!isSecure(cookie), `${url}: ${cookie}`);
        }
      }
    });
  }
}
