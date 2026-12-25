// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The provider's redirect hits the callback with a `state` token and the browser's own cookies. The state names the
 * person the sign-in belongs to. The callback finishes it only in the session that started it. A return from another
 * person's session finishes nothing and creates no connection. A return that carries no session at all is held only
 * when it comes from the machine the server runs on (the system browser a desktop app opens): nothing is exchanged or
 * connected until the session that started the sign-in claims it, and no other session can. From anywhere else it
 * finishes nothing and holds nothing, so a link passed to someone else cannot be completed for the sender to claim. This file is the proof the access manifest names for
 * `GET /_ref/provider-auth/callback` and `POST /_ref/connectors/:connectorId/provider-auth-claim`.
 */

import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import test, { after, before } from "node:test";

import { registerConnector } from "../server/auth.ts";
import { createRemoteAccessConfigStore, remoteAccessConfigPath } from "../server/remote-access-store.ts";
import { createInProcessPendingAuthStore, hashClaimSecret } from "../server/routes/ref-provider-auth.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { installReleasesForServer } from "./helpers/installed-collection-profiles.ts";
import { openPersonalDb, readSchema } from "./helpers/people/personal-data.ts";
import { changedTables, hashPersonRows } from "./helpers/people/row-fingerprint.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

export const PROVIDER_CALLBACK_PROOF =
  "a provider callback finishes only in the session that started it, and attaches the connection to that person";

const MANIFEST = withFixtureSourceDeclaration(
  {
    capabilities: {
      auth: { deployment_config: ["TEST_PROVIDER_CLIENT_ID", "TEST_PROVIDER_CLIENT_SECRET"], kind: "oauth" },
      proven: { provider_auth_lifecycle: true },
      refresh_policy: {
        background_safe: true,
        interaction_posture: "credentials",
        rationale: "Synthetic provider can refresh with stored OAuth tokens.",
        recommended_interval_seconds: 900,
        recommended_mode: "automatic",
      },
    },
    connector_id: "test-provider",
    connector_key: "test-provider",
    display_name: "Test Provider",
    manifest_uri: "https://sources.example/test-provider",
    protocol_version: "0.1.0",
    runtime_requirements: { bindings: { network: { required: true } } },
    setup: { modality: "provider_authorization" },
    streams: [
      {
        name: "items",
        primary_key: ["id"],
        schema: { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      },
    ],
    version: "1.0.0",
  },
  { sourceId: "https://sources.example/test-provider" },
);

const states: string[] = [];
const exchangedCodes: string[] = [];
const accountFor: Record<string, string> = {};
const exchanger = {
  // biome-ignore lint/suspicious/useAwait: matches the dependency contract
  async exchangeCode(args: { code: string }) {
    exchangedCodes.push(args.code);
    return { accessToken: `tok_${args.code}`, tokenKind: "bearer" as const };
  },
  // biome-ignore lint/suspicious/useAwait: matches the dependency contract
  async initiateAuthorization(args: { state: string }) {
    states.push(args.state);
    return { authorizationUrl: `https://provider.example/oauth/authorize?state=${args.state}` };
  },
  // biome-ignore lint/suspicious/useAwait: matches the dependency contract
  async runInventoryOrTest(args: { tokens: { accessToken: string } }) {
    const account = accountFor[args.tokens.accessToken] ?? "unknown";
    return [{ accountId: account, displayLabel: `${account}@example.com` }];
  },
  // biome-ignore lint/suspicious/useAwait: matches the dependency contract
  async storeTokens() {
    /* the double keeps nothing */
  },
};

const ENV = { TEST_PROVIDER_CLIENT_ID: "test-provider-client-id", TEST_PROVIDER_CLIENT_SECRET: "test-provider-client-secret" };
const previousEnv = new Map(Object.keys(ENV).map((key) => [key, process.env[key]]));
let world: PeopleWorld;
// What the desktop configures for its own console, whatever the owner's remote-access setting: not remote access.
const DESKTOP_ADDRESS = "http://127.0.0.1:7664";
const PUBLIC_ADDRESS = "https://vault.example.com";
let publicAddress: string | null = DESKTOP_ADDRESS;
// The owner's saved setting is the real file the server reads; a host that has settled and carries no relay.
const reachabilityService = { mayCarryOutsideRequests: () => false, publishedOrigins: () => [], stop: async () => {} };
const savedSetting = () => createRemoteAccessConfigStore(process.env.PDPP_DATA_DIR as string);
async function setSavedRemoteAccess(on: boolean): Promise<void> {
  if (!on) {
    await rm(remoteAccessConfigPath(process.env.PDPP_DATA_DIR as string), { force: true });
    return;
  }
  await savedSetting().save({
    console_port: 4310,
    fields: {
      PDPP_BIND_HOST: "127.0.0.1",
      PDPP_REFERENCE_ORIGIN: "https://vault.example.com",
      PDPP_TRUSTED_HOSTS: "vault.example.com",
      PDPP_TRUSTED_PROXIES: "",
    },
    posture: "public_url",
    provider: "user_supplied_origin",
  });
}
let uninstall: () => void = () => undefined;
before(async () => {
  Object.assign(process.env, ENV);
  // A provider sign-in reads the connector's installed release.
  uninstall = await installReleasesForServer([MANIFEST as Record<string, unknown>]);
  world = await startPeopleWorld({
    providerAuth: { configuredConnectorKeys: ["test-provider"], exchanger: exchanger as never },
    configuredPublicAddress: () => publicAddress,
    reachability: { service: reachabilityService as never },
  });
  await registerConnector(MANIFEST);
});
after(async () => {
  await world?.close();
  uninstall();
  for (const [key, value] of previousEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function json(path: string, init: RequestInit = {}) {
  const response = await fetch(new URL(path, world.asUrl), init);
  const text = await response.text();
  // The answer is JSON or text depending on the route; the callers read fields by name.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let body: any = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    /* keep text */
  }
  return { body, status: response.status };
}

const connectionsOf = async (who: "A" | "B") => {
  const listed = await json("/_ref/connections?connector_id=test-provider", {
    headers: { Cookie: world.people[who].sessionCookie },
  });
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  return (listed.body.data as { display_name?: string; account_label?: string; connector_instance_id: string }[]).map((c) =>
    JSON.stringify(c),
  );
};

test(PROVIDER_CALLBACK_PROOF, async () => {
  const start = async (who: "A" | "B") => {
    const before = states.length;
    const initiated = await json("/_ref/connectors/test-provider/provider-auth-initiate", {
      headers: { Cookie: world.people[who].sessionCookie },
      method: "POST",
    });
    assert.equal(initiated.status, 201, JSON.stringify(initiated.body));
    assert.equal(states.length, before + 1);
    return states[before] as string;
  };
  accountFor.tok_codeA = "acct_of_A";
  accountFor.tok_codeB = "acct_of_B";
  const stateA = await start("A");
  const stateB = await start("B");
  assert.notEqual(stateA, stateB);
  const exchangedBefore = exchangedCodes.length;

  // A sends the authorization link to B. B authorizes B's own provider account, and the redirect for it reaches the
  // callback in B's browser, carrying A's state and B's session. Nothing is exchanged and nothing is saved.
  const forwarded = await json(`/_ref/provider-auth/callback?code=codeA&state=${stateA}`, {
    headers: { Cookie: world.people.B.sessionCookie },
  });
  assert.equal(forwarded.status, 403, JSON.stringify(forwarded.body));
  assert.equal(forwarded.body?.error?.code, "provider_auth_session_mismatch");
  // A call that says the provider refused cannot cancel A's sign-in from another person's session either.
  const cancelled = await json(`/_ref/provider-auth/callback?error=access_denied&state=${stateA}`, {
    headers: { Cookie: world.people.B.sessionCookie },
  });
  assert.equal(cancelled.status, 403, JSON.stringify(cancelled.body));
  assert.equal(exchangedCodes.length, exchangedBefore, "no code was exchanged for a refused callback");
  assert.equal((await connectionsOf("A")).length, 0, "A has no connection yet");
  assert.equal((await connectionsOf("B")).length, 0, "B has none: A's link did not connect B's account");

  // The refusals kept A's sign-in alive: finishing it in A's own session works.
  const landed = await json(`/_ref/provider-auth/callback?code=codeA&state=${stateA}`, {
    headers: { Cookie: world.people.A.sessionCookie },
  });
  assert.equal(landed.status, 201, JSON.stringify(landed.body));
  const aOwn = await connectionsOf("A");
  const bOwn = await connectionsOf("B");
  assert.equal(aOwn.length, 1, "A has the connection");
  assert.ok(aOwn[0]?.includes("acct_of_A"), "it is the account A authorized");
  assert.equal(bOwn.length, 0, "B has none");

  // The state token is used up: replaying it creates nothing for anyone.
  const replay = await json(`/_ref/provider-auth/callback?code=codeA&state=${stateA}`, {
    headers: { Cookie: world.people.A.sessionCookie },
  });
  assert.equal(replay.status, 400);
  assert.equal(replay.body?.error?.code, "provider_auth_state_invalid");
  assert.equal((await connectionsOf("B")).length, 0);

  // B's own state finishes in B's own session, and not in A's.
  const crossed = await json(`/_ref/provider-auth/callback?code=codeB&state=${stateB}`, {
    headers: { Cookie: world.people.A.sessionCookie },
  });
  assert.equal(crossed.status, 403, JSON.stringify(crossed.body));
  const own = await json(`/_ref/provider-auth/callback?code=codeB&state=${stateB}`, {
    headers: { Cookie: world.people.B.sessionCookie },
  });
  assert.equal(own.status, 201, JSON.stringify(own.body));
  const bAfter = await connectionsOf("B");
  assert.equal(bAfter.length, 1);
  assert.ok(bAfter[0]?.includes("acct_of_B"));
  assert.equal((await connectionsOf("A")).length, 1, "A's list did not change");
});

// The two route-keyed proofs below add to the one above. Each uses accounts of its own, so what it counts is what it caused.

async function authorizationFor(who: "A" | "B"): Promise<string> {
  const before = states.length;
  const initiated = await json("/_ref/connectors/test-provider/provider-auth-initiate", {
    headers: { Cookie: world.people[who].sessionCookie },
    method: "POST",
  });
  assert.equal(initiated.status, 201, JSON.stringify(initiated.body));
  assert.equal(states.length, before + 1, "one authorization state was issued");
  return states[before] as string;
}

async function rowsOf(who: "A" | "B") {
  const db = openPersonalDb(world.backend);
  const schema = await readSchema(db);
  return { db, hash: await hashPersonRows(db, schema, world.people[who].subject), schema };
}

test("AS POST /_ref/connectors/:connectorId/provider-auth-initiate", async () => {
  accountFor.tok_codeInitiate = "acct_initiated_by_B";
  const aBefore = await connectionsOf("A");
  const bBefore = await connectionsOf("B");
  // B starts the authorization. A is the person with a session open when the redirect arrives: the sign-in belongs
  // to B's session, so A's session finishes nothing and B's session finishes it as B's.
  const state = await authorizationFor("B");
  const refused = await json(`/_ref/provider-auth/callback?code=codeInitiate&state=${state}`, {
    headers: { Cookie: world.people.A.sessionCookie },
  });
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.deepEqual(await connectionsOf("A"), aBefore, "A's connections did not change");
  assert.deepEqual(await connectionsOf("B"), bBefore, "nothing was saved for B yet");
  const landed = await json(`/_ref/provider-auth/callback?code=codeInitiate&state=${state}`, {
    headers: { Cookie: world.people.B.sessionCookie },
  });
  assert.equal(landed.status, 201, JSON.stringify(landed.body));
  const bAfter = await connectionsOf("B");
  assert.equal(bAfter.length, bBefore.length + 1, "the connection is B's, the person who started it");
  assert.ok(bAfter.some((connection) => connection.includes("acct_initiated_by_B")));
  assert.deepEqual(await connectionsOf("A"), aBefore, "A's connections did not change");
});

test("AS GET /_ref/provider-auth/callback", async () => {
  accountFor.tok_codeCallback = "acct_called_back_for_A";
  const state = await authorizationFor("A");
  const aBefore = await connectionsOf("A");
  const bBefore = await connectionsOf("B");
  const { db, hash, schema } = await rowsOf("B");
  const exchangedBefore = exchangedCodes.length;
  // The redirect arrives while B is the person signed in, and it carries A's state: it is refused.
  const refused = await json(`/_ref/provider-auth/callback?code=codeCallback&state=${state}`, {
    headers: { Cookie: world.people.B.sessionCookie },
  });
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.equal(refused.body?.error?.code, "provider_auth_session_mismatch");
  assert.equal(exchangedCodes.length, exchangedBefore, "the provider's code was not exchanged");
  assert.deepEqual(await connectionsOf("A"), aBefore, "nothing was saved for A");
  assert.deepEqual(await connectionsOf("B"), bBefore, "nothing was saved for B");
  assert.deepEqual(changedTables(hash, await hashPersonRows(db, schema, world.people.B.subject)), [], "none of B's rows changed");
  // A's own session finishes it, and the connection is A's.
  const landed = await json(`/_ref/provider-auth/callback?code=codeCallback&state=${state}`, {
    headers: { Cookie: world.people.A.sessionCookie },
  });
  assert.equal(landed.status, 201, JSON.stringify(landed.body));
  const aAfter = await connectionsOf("A");
  assert.equal(aAfter.length, aBefore.length + 1, "the connection is A's, whose state it carried");
  assert.ok(aAfter.some((connection) => connection.includes("acct_called_back_for_A")));
  assert.deepEqual(await connectionsOf("B"), bBefore, "B's connections did not change");
  assert.deepEqual(changedTables(hash, await hashPersonRows(db, schema, world.people.B.subject)), [], "none of B's rows changed");
  // The state is used up: replaying it, with either person signed in, changes nothing.
  for (const who of ["A", "B"] as const) {
    const replay = await json(`/_ref/provider-auth/callback?code=codeCallback&state=${state}`, {
      headers: { Cookie: world.people[who].sessionCookie },
    });
    assert.equal(replay.status, 400);
    assert.equal(replay.body?.error?.code, "provider_auth_state_invalid");
  }
  assert.deepEqual(await connectionsOf("A"), aAfter, "the replay made nothing for A");
  assert.deepEqual(await connectionsOf("B"), bBefore, "the replay made nothing for B");
});

test("AS POST /_ref/connectors/:connectorId/provider-auth-claim", async () => {
  accountFor.tok_codeHeld = "acct_held_for_A";
  const state = await authorizationFor("A");
  const aBefore = await connectionsOf("A");
  const bBefore = await connectionsOf("B");
  const { db, hash, schema } = await rowsOf("B");
  const exchangedBefore = exchangedCodes.length;
  const claim = (who: "A" | "B") =>
    json("/_ref/connectors/test-provider/provider-auth-claim", {
      headers: { Cookie: world.people[who].sessionCookie },
      method: "POST",
    });

  // The link goes to someone elsewhere, who completes it in a browser with no session. A proxy in front of the
  // server reports their address, so the request is not proven to come from this machine: it is refused, nothing is
  // held, and A's sign-in is still alive.
  for (const remoteHeaders of [{ "X-Forwarded-For": "203.0.113.7" }, { "X-Pdpp-For-Remote-Request": "1" }]) {
    const remote = await json(`/_ref/provider-auth/callback?code=codeRemote&state=${state}`, { headers: remoteHeaders });
    assert.equal(remote.status, 403, JSON.stringify(remote.body));
    assert.equal(remote.body?.error?.code, "provider_auth_session_mismatch");
  }
  assert.equal(exchangedCodes.length, exchangedBefore, "a return from elsewhere exchanges nothing");
  const nothingHeld = await claim("A");
  assert.equal(nothingHeld.body?.claimed, false, "a return from elsewhere is not held for A to claim");
  assert.equal(exchangedCodes.length, exchangedBefore, "the claim exchanged nothing");
  assert.deepEqual(await connectionsOf("A"), aBefore, "A has no connection from a link someone else completed");

  // The provider sends the system browser on this machine back, and it holds no session. The return is kept, not used.
  const returned = await json(`/_ref/provider-auth/callback?code=codeHeld&state=${state}`);
  assert.equal(returned.status, 200, JSON.stringify(returned.body));
  assert.match(String(returned.body), /Almost done/);
  assert.equal(exchangedCodes.length, exchangedBefore, "a return with no session exchanges nothing");
  assert.deepEqual(await connectionsOf("A"), aBefore, "nothing was saved for A yet");
  assert.deepEqual(await connectionsOf("B"), bBefore, "nothing was saved for B");

  // B is signed in, but B started nothing: B's session claims nothing and cannot take A's return, and a return
  // that carries B's session is refused without disturbing what is held.
  const bClaim = await claim("B");
  assert.equal(bClaim.status, 200, JSON.stringify(bClaim.body));
  assert.equal(bClaim.body?.claimed, false);
  const bReturn = await json(`/_ref/provider-auth/callback?code=codeBad&state=${state}`, {
    headers: { Cookie: world.people.B.sessionCookie },
  });
  assert.equal(bReturn.status, 403, JSON.stringify(bReturn.body));
  assert.equal(exchangedCodes.length, exchangedBefore, "B's attempts exchanged nothing");
  assert.deepEqual(await connectionsOf("B"), bBefore, "B has no connection from A's sign-in");
  assert.deepEqual(changedTables(hash, await hashPersonRows(db, schema, world.people.B.subject)), [], "none of B's rows changed");

  // A's session claims it: the connection is A's, made from the code the provider returned.
  const claimed = await claim("A");
  assert.equal(claimed.status, 201, JSON.stringify(claimed.body));
  assert.deepEqual(exchangedCodes.slice(exchangedBefore), ["codeHeld"], "the held code was exchanged once, by the claim");
  const aAfter = await connectionsOf("A");
  assert.equal(aAfter.length, aBefore.length + 1, "the connection is A's");
  assert.ok(aAfter.some((connection) => connection.includes("acct_held_for_A")));
  assert.deepEqual(await connectionsOf("B"), bBefore, "B's connections did not change");
  assert.deepEqual(changedTables(hash, await hashPersonRows(db, schema, world.people.B.subject)), [], "none of B's rows changed");

  // It is used up: a second claim finds nothing, and replaying the return creates nothing.
  const again = await claim("A");
  assert.equal(again.body?.claimed, false);
  const replay = await json(`/_ref/provider-auth/callback?code=codeHeld&state=${state}`);
  assert.equal(replay.status, 400);
  assert.equal(exchangedCodes.length, exchangedBefore + 1, "nothing was exchanged again");
  assert.deepEqual(await connectionsOf("A"), aAfter, "A's list did not change again");
});

test("a provider return with no session is refused with the remote-access reason while remote access is on", async () => {
  accountFor.tok_codeAfterRemote = "acct_after_remote_for_A";
  const state = await authorizationFor("A");
  const aBefore = await connectionsOf("A");
  const exchangedBefore = exchangedCodes.length;
  const claim = () =>
    json("/_ref/connectors/test-provider/provider-auth-claim", {
      headers: { Cookie: world.people.A.sessionCookie },
      method: "POST",
    });

  // The system browser on this computer returns with no session, but a relay may be carrying outside callers, so
  // nothing can be proven. The page says why and what to do, nothing is held, and the sign-in stays alive.
  await setSavedRemoteAccess(true);
  try {
    const refused = await json(`/_ref/provider-auth/callback?code=codeRemoteOn&state=${state}`);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body?.error?.code, "provider_auth_remote_access_on");
    assert.match(String(refused.body?.error?.message), /turn off remote access in DataConnect Settings/);
    assert.match(String(refused.body?.error?.message), /turn remote access back on/);
    assert.equal(exchangedCodes.length, exchangedBefore, "a refused return exchanges nothing");
    assert.deepEqual(await connectionsOf("A"), aBefore, "nothing was saved");

    // The same words for a return that does not look like this computer's at all: the console's proxy marks it as
    // made for someone elsewhere (the "my devices only" posture reaches the server by its LAN address), or a proxy
    // reports another client. Nothing about where it came from is proven, and the words are true either way.
    for (const headers of [
      { "X-Pdpp-For-Remote-Request": "1" },
      { "X-Forwarded-For": "203.0.113.7" },
      { "X-Forwarded-Host": "192.168.1.50:3000" },
    ]) {
      const elsewhere = await json(`/_ref/provider-auth/callback?code=codeRemoteOn&state=${state}`, { headers });
      assert.equal(elsewhere.status, 403, JSON.stringify(headers));
      assert.equal(elsewhere.body?.error?.code, "provider_auth_remote_access_on", JSON.stringify(headers));
      assert.match(String(elsewhere.body?.error?.message), /turn off remote access in DataConnect Settings/);
    }
    assert.equal(exchangedCodes.length, exchangedBefore, "a refused return exchanges nothing");

    // The window that started the sign-in is told the same, once, and nothing is held for it to claim.
    const told = await claim();
    assert.equal(told.status, 200, JSON.stringify(told.body));
    assert.equal(told.body?.claimed, false);
    assert.equal(told.body?.blocked, "remote_access_on");
    assert.match(String(told.body?.message), /turn off remote access in DataConnect Settings/);
    assert.equal((await claim()).body?.blocked, undefined, "the reason is shown once");
  } finally {
    await setSavedRemoteAccess(false);
  }

  // The state was kept: with remote access off, the same sign-in is held for A and then finishes under A.
  const held = await json(`/_ref/provider-auth/callback?code=codeAfterRemote&state=${state}`);
  assert.equal(held.status, 200, JSON.stringify(held.body));
  assert.match(String(held.body), /Almost done/);
  const finished = await claim();
  assert.equal(finished.status, 201, JSON.stringify(finished.body));
  assert.deepEqual(exchangedCodes.slice(exchangedBefore), ["codeAfterRemote"]);
  assert.ok((await connectionsOf("A")).some((connection) => connection.includes("acct_after_remote_for_A")));
});

test("the remote-access words follow the owner's setting now: a public address counts, and turning it off stops them", async () => {
  const state = await authorizationFor("A");
  const claim = () =>
    json("/_ref/connectors/test-provider/provider-auth-claim", {
      headers: { Cookie: world.people.A.sessionCookie },
      method: "POST",
    });
  const returnFrom = (headers: Record<string, string>) =>
    json(`/_ref/provider-auth/callback?code=codeSetting&state=${state}`, { headers });

  // Setting off, no public address: a return from elsewhere is the plain mismatch, and A's window is told nothing.
  const plain = await returnFrom({ "X-Forwarded-For": "203.0.113.7" });
  assert.equal(plain.body?.error?.code, "provider_auth_session_mismatch");
  assert.equal((await claim()).body?.blocked, undefined);

  // A public address is configured (ngrok, Cloudflare or AS_PUBLIC_URL): remote access is on in that form too.
  publicAddress = PUBLIC_ADDRESS;
  try {
    const viaPublicUrl = await returnFrom({ "X-Forwarded-For": "203.0.113.7" });
    assert.equal(viaPublicUrl.status, 403, JSON.stringify(viaPublicUrl.body));
    assert.equal(viaPublicUrl.body?.error?.code, "provider_auth_remote_access_on");
  } finally {
    publicAddress = DESKTOP_ADDRESS;
  }

  // The refusal marked A's sign-in. The owner then turns remote access off: the first claim after that is not told
  // to turn it off again, and nothing is held.
  const afterOff = await claim();
  assert.equal(afterOff.status, 200, JSON.stringify(afterOff.body));
  assert.equal(afterOff.body?.claimed, false);
  assert.equal(afterOff.body?.blocked, undefined, "a retry right after turning remote access off is not told to turn it off");

  // Setting on, mark set, then the claim runs while it is still on: the window is told.
  await setSavedRemoteAccess(true);
  try {
    assert.equal((await returnFrom({ "X-Pdpp-For-Remote-Request": "1" })).body?.error?.code, "provider_auth_remote_access_on");
    assert.equal((await claim()).body?.blocked, "remote_access_on");
  } finally {
    await setSavedRemoteAccess(false);
  }
});

test("a configured public address holds nothing, even when the return looks like this device", async () => {
  // A proxy on the same machine reaches the server from a loopback address and adds no client address, so the return
  // looks exactly like the desktop's own browser. The install is told its public address, so nothing is held.
  const state = await authorizationFor("A");
  const claim = () =>
    json("/_ref/connectors/test-provider/provider-auth-claim", {
      headers: { Cookie: world.people.A.sessionCookie },
      method: "POST",
    });
  const exchangedBefore = exchangedCodes.length;

  publicAddress = PUBLIC_ADDRESS;
  try {
    const viaProxy = await json(`/_ref/provider-auth/callback?code=codeViaProxy&state=${state}`);
    assert.equal(viaProxy.status, 403, JSON.stringify(viaProxy.body));
    assert.equal(viaProxy.body?.error?.code, "provider_auth_remote_access_on");
    assert.equal(exchangedCodes.length, exchangedBefore, "nothing was exchanged");
  } finally {
    publicAddress = DESKTOP_ADDRESS;
  }
  const nothingHeld = await claim();
  assert.equal(nothingHeld.body?.claimed, false, "nothing was held for A to claim");

  // The same return with no public address is the desktop's own browser, and is held: the test is about the address.
  const held = await json(`/_ref/provider-auth/callback?code=codeNoProxy&state=${state}`);
  assert.equal(held.status, 200, JSON.stringify(held.body));
  assert.match(String(held.body), /Almost done/);
});

test("the desktop's own inputs (a loopback console address, remote access off) hold this device's return and keep the plain words for any other", async () => {
  assert.equal(publicAddress, DESKTOP_ADDRESS, "the world is configured as the desktop is");
  const claim = () =>
    json("/_ref/connectors/test-provider/provider-auth-claim", {
      headers: { Cookie: world.people.A.sessionCookie },
      method: "POST",
    });

  // A return from this device is held, and A's window claims it.
  const heldState = await authorizationFor("A");
  const held = await json(`/_ref/provider-auth/callback?code=codeDesktop&state=${heldState}`);
  assert.equal(held.status, 200, JSON.stringify(held.body));
  assert.match(String(held.body), /Almost done/);
  assert.equal((await claim()).status, 201);

  // A return that is not proven to be this device's gets the plain mismatch, not words about remote access that
  // is already off, and A's window is told nothing.
  const otherState = await authorizationFor("A");
  const other = await json(`/_ref/provider-auth/callback?code=codeElsewhere&state=${otherState}`, {
    headers: { "X-Forwarded-For": "203.0.113.7" },
  });
  assert.equal(other.status, 403, JSON.stringify(other.body));
  assert.equal(other.body?.error?.code, "provider_auth_session_mismatch");
  assert.equal((await claim()).body?.blocked, undefined);
});

test("a sign-in a claim already took is not found again by a late remote-access refusal", () => {
  const store = createInProcessPendingAuthStore();
  const entry = {
    connectorId: "test-provider",
    createdAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2026-01-01T00:10:00.000Z",
    ownerSessionIdHash: "hash-A",
    ownerSubjectId: "sub-A",
    redirectUri: "https://example.test/cb",
    releaseFence: "fence",
  };
  const match = { connectorId: "test-provider", now: "2026-01-01T00:05:00.000Z", ownerSessionIdHash: "hash-A" };
  // Used up before the refusal marks it: the mark does not bring it back.
  store.markRefusedForRemoteAccess("gone");
  assert.equal(store.get("gone"), null);
  // Holding a code for a claim: not marked either.
  store.put("held", { ...entry, heldCode: "code" });
  store.markRefusedForRemoteAccess("held");
  assert.equal(store.takeRefusedForRemoteAccess(match), false);
  // Still waiting: marked, and reported once.
  store.put("waiting", entry);
  store.markRefusedForRemoteAccess("waiting");
  assert.equal(store.takeRefusedForRemoteAccess(match), true);
  assert.equal(store.takeRefusedForRemoteAccess(match), false);
});

const DEEP_LINK_RE = /dataconnect:\/\/provider-auth\/claim\?connector=test-provider&secret=(pcs_[A-Za-z0-9_-]+)/;

test("the desktop app takes a provider return through its deep link, with a one-time secret, even with remote access on", async () => {
  accountFor.tok_codeDeepLink = "acct_deep_link_for_A";
  const state = await authorizationFor("A");
  const aBefore = await connectionsOf("A");
  const bBefore = await connectionsOf("B");
  const exchangedBefore = exchangedCodes.length;
  const claim = (who: "A" | "B", secret?: string) =>
    json("/_ref/connectors/test-provider/provider-auth-claim", {
      body: JSON.stringify(secret === undefined ? {} : { secret }),
      headers: { "Content-Type": "application/json", Cookie: world.people[who].sessionCookie },
      method: "POST",
    });

  process.env.PDPP_MANAGED_DESKTOP_HOST = "1";
  await setSavedRemoteAccess(true);
  try {
    // A cancel from a browser with no session does not cancel A's sign-in.
    const cancelled = await json(`/_ref/provider-auth/callback?error=access_denied&state=${state}`, {
      headers: { "X-Forwarded-For": "203.0.113.7" },
    });
    assert.equal(cancelled.status, 400);

    // The system browser returns with no session. Remote access is on, so it is not proven to be this computer's,
    // and it does not need to be: the page opens the app's deep link by itself, with a one-time secret.
    const returned = await json(`/_ref/provider-auth/callback?code=codeDeepLink&state=${state}`, {
      headers: { "X-Forwarded-For": "203.0.113.7" },
    });
    assert.equal(returned.status, 200, JSON.stringify(returned.body));
    const page = String(returned.body);
    const secret = page.match(DEEP_LINK_RE)?.[1];
    assert.ok(secret, "the page carries the deep link to the app");
    assert.match(page, /window\.location\.replace\(/, "the page opens the link by itself");
    const visible = page.replace(/<script>[\s\S]*?<\/script>/g, "");
    assert.ok(!visible.includes("dataconnect://") && !visible.includes(secret), "no address or secret is shown on the page");
    assert.ok(!/<a\s/i.test(page), "no link to copy");
    assert.equal(exchangedCodes.length, exchangedBefore, "a return with no session exchanges nothing");

    // The starting session alone is not enough, nor is a wrong secret, nor is the secret in another person's session.
    const waiting = (await claim("A")).body;
    assert.equal(waiting?.claimed, false, "no secret");
    assert.equal(waiting?.waiting, "app_not_opened", "the window that started it says what to do");
    assert.match(String(waiting?.message), /press Open DataConnect/);
    assert.match(page, /<button[^>]*>Open DataConnect<\/button>/, "a refused question can be asked again");
    assert.equal((await claim("B")).body?.waiting, undefined, "another person's window is told nothing");
    assert.equal((await claim("A", "pcs_wrong")).body?.claimed, false, "wrong secret");
    assert.equal((await claim("B", secret)).body?.claimed, false, "another person's session");
    assert.equal(exchangedCodes.length, exchangedBefore);
    assert.deepEqual(await connectionsOf("B"), bBefore);

    // The starting session with the secret finishes it, once.
    const done = await claim("A", secret);
    assert.equal(done.status, 201, JSON.stringify(done.body));
    assert.deepEqual(exchangedCodes.slice(exchangedBefore), ["codeDeepLink"]);
    const aAfter = await connectionsOf("A");
    assert.equal(aAfter.length, aBefore.length + 1);
    assert.ok(aAfter.some((connection) => connection.includes("acct_deep_link_for_A")));
    assert.equal((await claim("A", secret)).body?.claimed, false, "the secret is single-use");
    assert.equal((await claim("A")).body?.waiting, undefined, "and nothing waits any more");
    assert.deepEqual(await connectionsOf("B"), bBefore);
  } finally {
    delete process.env.PDPP_MANAGED_DESKTOP_HOST;
    await setSavedRemoteAccess(false);
  }
});

test("the desktop app still finishes this device's return without the link while remote access is off", async () => {
  accountFor.tok_codeDesktopHere = "acct_desktop_here_for_A";
  const state = await authorizationFor("A");
  process.env.PDPP_MANAGED_DESKTOP_HOST = "1";
  try {
    const returned = await json(`/_ref/provider-auth/callback?code=codeDesktopHere&state=${state}`);
    assert.equal(returned.status, 200, JSON.stringify(returned.body));
    assert.doesNotMatch(String(returned.body), DEEP_LINK_RE);
    const done = await json("/_ref/connectors/test-provider/provider-auth-claim", {
      body: "{}",
      headers: { "Content-Type": "application/json", Cookie: world.people.A.sessionCookie },
      method: "POST",
    });
    assert.equal(done.status, 201, JSON.stringify(done.body));
  } finally {
    delete process.env.PDPP_MANAGED_DESKTOP_HOST;
  }
});

test("a held sign-in and its secret expire together", () => {
  const store = createInProcessPendingAuthStore();
  const entry = {
    claimSecretHash: hashClaimSecret("pcs_secret"),
    connectorId: "test-provider",
    createdAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2026-01-01T00:10:00.000Z",
    heldCode: "code",
    ownerSessionIdHash: "hash-A",
    ownerSubjectId: "sub-A",
    redirectUri: "https://example.test/cb",
    releaseFence: "fence",
  };
  store.put("state", entry);
  const match = { claimSecret: "pcs_secret", connectorId: "test-provider", ownerSessionIdHash: "hash-A" };
  assert.equal(store.takeHeld({ ...match, now: "2026-01-01T00:10:01.000Z" }), null, "expired");
  assert.equal(store.takeHeld({ ...match, claimSecret: "pcs_other", now: "2026-01-01T00:05:00.000Z" }), null);
  assert.equal(store.waitsForSecret({ ...match, now: "2026-01-01T00:10:01.000Z" }), false, "an expired one does not wait");
  assert.equal(store.waitsForSecret({ ...match, now: "2026-01-01T00:05:00.000Z" }), true);
  const { claimSecretHash: _secret, heldCode: _code, ...underWay } = entry;
  store.put("newer", underWay);
  assert.equal(store.waitsForSecret({ ...match, now: "2026-01-01T00:05:00.000Z" }), false, "a newer attempt is under way");
  store.delete("newer");
  assert.ok(store.takeHeld({ ...match, now: "2026-01-01T00:05:00.000Z" }), "in time, with the secret");
});
