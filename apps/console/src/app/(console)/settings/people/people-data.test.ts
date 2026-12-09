// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";

let desktop = false;
const local = "http://127.0.0.1:1421";
// The address this console is reached at, which a server's invite link uses.
let reachedAt = local;
const lan = "http://192.168.1.3";
const publicAddress = "https://home.example.test";
let route:
  | {
      origin: string;
      presentation: { label: string };
      published: string;
      verification: { status: string; vantage: string; validUntil: { known: boolean; value: string } };
    }
  | undefined;

mock.module("server-only", { exports: {} });
mock.module("../settings-host.ts", { exports: { isManagedDesktopHost: () => desktop } });
mock.module("../../lib/owner-token.ts", {
  exports: {
    referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init),
    getAsInternalUrl: () => local,
    getReferencePublicOrigin: () => reachedAt,
    withOwnerSessionCookie: (init: RequestInit) => init,
  },
});
mock.module("../reachability-forward.ts", {
  exports: { forwardReachability: () => ({ result: { ok: true, data: { routes: route ? [route] : [] } } }) },
});

test("desktop and server invitations use only an address another person can open", async (t) => {
  const { peopleInviteTarget } = await import("./people-data.ts");
  const configured = process.env.PDPP_REFERENCE_ORIGIN;
  const port = process.env.PORT;
  t.after(() => {
    if (configured === undefined) {
      delete process.env.PDPP_REFERENCE_ORIGIN;
    } else {
      process.env.PDPP_REFERENCE_ORIGIN = configured;
    }
    if (port === undefined) {
      delete process.env.PORT;
    } else {
      process.env.PORT = port;
    }
  });

  delete process.env.PDPP_REFERENCE_ORIGIN;
  // A server reached only at this computer's own address makes no link; a private-network one is marked.
  assert.deepEqual(await peopleInviteTarget(), { kind: "unavailable" });
  reachedAt = "http://[::1]:3000";
  assert.deepEqual(await peopleInviteTarget(), { kind: "unavailable" });
  reachedAt = lan;
  assert.deepEqual(await peopleInviteTarget(), { kind: "server", outside: false });
  reachedAt = publicAddress;
  assert.deepEqual(await peopleInviteTarget(), { kind: "server", outside: true });

  desktop = true;
  assert.deepEqual(await peopleInviteTarget(), { kind: "unavailable" });

  process.env.PORT = "41421";
  process.env.PDPP_REFERENCE_ORIGIN = lan;
  assert.deepEqual(await peopleInviteTarget(), { kind: "desktop", origin: `${lan}:41421`, outside: false });

  process.env.PDPP_REFERENCE_ORIGIN = publicAddress;
  assert.deepEqual(await peopleInviteTarget(), { kind: "desktop", origin: publicAddress, outside: true });

  delete process.env.PDPP_REFERENCE_ORIGIN;
  route = {
    origin: publicAddress,
    presentation: { label: "Verified" },
    published: publicAddress,
    verification: { status: "verified", vantage: "public", validUntil: { known: true, value: "2099-01-01T00:00:00Z" } },
  };
  assert.deepEqual(await peopleInviteTarget(), { kind: "desktop", origin: publicAddress, outside: true });
  route.presentation.label = "Needs your action";
  assert.deepEqual(await peopleInviteTarget(), { kind: "unavailable" });
  route.presentation.label = "Verified";
  route.verification.validUntil.value = "2000-01-01T00:00:00Z";
  assert.deepEqual(await peopleInviteTarget(), { kind: "unavailable" });
});

test("a help link may use any address the desktop answers at, so the one the person's browser used is found", async (t) => {
  const { helpLinkAddresses } = await import("./people-data.ts");
  const configured = process.env.PDPP_REFERENCE_ORIGIN;
  t.after(() => {
    if (configured === undefined) {
      delete process.env.PDPP_REFERENCE_ORIGIN;
    } else {
      process.env.PDPP_REFERENCE_ORIGIN = configured;
    }
  });
  desktop = true;
  process.env.PDPP_REFERENCE_ORIGIN = `${lan}:41421`;
  route = {
    origin: publicAddress,
    presentation: { label: "Verified" },
    published: publicAddress,
    verification: { status: "verified", vantage: "public", validUntil: { known: true, value: "2099-01-01T00:00:00Z" } },
  };
  // An invitation takes the first; a help link is offered both, the local-network one and the verified public one.
  assert.deepEqual(await helpLinkAddresses(), [`${lan}:41421`, publicAddress]);
  route.presentation.label = "Needs your action";
  assert.deepEqual(await helpLinkAddresses(), [`${lan}:41421`], "an address not verified now is not one the server answers at");
  desktop = false;
  reachedAt = publicAddress;
  assert.deepEqual(await helpLinkAddresses(), [publicAddress]);
});

test("a people request to a server that never answers gives up with a 503 instead of waiting", async () => {
  const { requestPeople } = await import("./people-data.ts");
  const original = globalThis.fetch;
  globalThis.fetch = ((_url: unknown, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    })) as typeof fetch;
  try {
    const response = await requestPeople("/owner/people/first-invite", { signInName: "ada" }, 20);
    assert.equal(response.status, 503);
  } finally {
    globalThis.fetch = original;
  }
});
