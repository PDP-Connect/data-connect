// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The provider-authorization callback carries no session: the provider's redirect hits it with a `state` token.
 * Whose connection it creates is decided by who the state token was issued to, not by who is signed in when the
 * redirect arrives. This file is the proof the access manifest names for `GET /_ref/provider-auth/callback`.
 */

import assert from "node:assert/strict";
import test, { after, before } from "node:test";

import { registerConnector } from "../server/auth.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { installReleasesForServer } from "./helpers/installed-collection-profiles.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

export const PROVIDER_CALLBACK_PROOF =
  "a provider callback attaches the connection to the person its state token was issued to, whoever is signed in";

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
const accountFor: Record<string, string> = {};
const exchanger = {
  // biome-ignore lint/suspicious/useAwait: matches the dependency contract
  async exchangeCode(args: { code: string }) {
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
let uninstall: () => void = () => undefined;
before(async () => {
  Object.assign(process.env, ENV);
  // A provider sign-in reads the connector's installed release.
  uninstall = await installReleasesForServer([MANIFEST as Record<string, unknown>]);
  world = await startPeopleWorld({
    providerAuth: { configuredConnectorKeys: ["test-provider"], exchanger: exchanger as never },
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

  // The redirect for A's authorization arrives, and it arrives while B is the person with a session open in that
  // browser. It carries no session, and B's cookie changes nothing: the connection is A's.
  const landed = await json(`/_ref/provider-auth/callback?code=codeA&state=${stateA}`, {
    headers: { Cookie: world.people.B.sessionCookie },
  });
  assert.equal(landed.status, 201, JSON.stringify(landed.body));
  const aOwn = await connectionsOf("A");
  const bOwn = await connectionsOf("B");
  assert.equal(aOwn.length, 1, "A has the connection");
  assert.ok(aOwn[0]?.includes("acct_of_A"), "it is the account A authorized");
  assert.equal(bOwn.length, 0, "B has none, though B's session was open on the redirect");

  // The state token is used up: replaying it creates nothing for anyone.
  const replay = await json(`/_ref/provider-auth/callback?code=codeA&state=${stateA}`, {
    headers: { Cookie: world.people.B.sessionCookie },
  });
  assert.equal(replay.status, 400);
  assert.equal(replay.body?.error?.code, "provider_auth_state_invalid");
  assert.equal((await connectionsOf("B")).length, 0);

  // B's own state belongs to B, with no session at all on the redirect.
  const own = await json(`/_ref/provider-auth/callback?code=codeB&state=${stateB}`);
  assert.equal(own.status, 201, JSON.stringify(own.body));
  const bAfter = await connectionsOf("B");
  assert.equal(bAfter.length, 1);
  assert.ok(bAfter[0]?.includes("acct_of_B"));
  assert.equal((await connectionsOf("A")).length, 1, "A's list did not change");
});
