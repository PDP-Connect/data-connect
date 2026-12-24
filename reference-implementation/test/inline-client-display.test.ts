// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Core "Metadata resolution": what an app says about itself in its request is used only when it registered no name. */

import assert from "node:assert/strict";
import test from "node:test";

import { approveGrant, getPendingConsent, parsePendingConsentRequestUri, retainClientDisplay, seedPreRegisteredClients } from "../server/auth.ts";
import { actAs, personActor } from "./helpers/people/actors.ts";
import { gmailManifest, startPeopleWorld } from "./helpers/people/world.ts";
import { scopeFor } from "./helpers/scope-for.ts";

const REDIRECT = "http://127.0.0.1:39999/callback";
const POLICY = "https://app.example/privacy?a=1";
const TERMS = "https://app.example/terms";

test("an app that registered no name is shown as its request describes it, and the permission keeps the shown links", async () => {
  const world = await startPeopleWorld();
  try {
    await seedPreRegisteredClients([
      { client_id: "nameless", metadata: { redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" } },
      { client_id: "named", metadata: { client_name: "Registered name", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" } },
    ] as Parameters<typeof seedPreRegisteredClients>[0]);
    const owner = world.people.A;
    const push = async (client_id: string, client_display?: string) => {
      const reply = await fetch(`${world.asUrl}/oauth/par`, {
        method: "POST",
        body: new URLSearchParams({
          authorization_details: JSON.stringify([{
            access_mode: "continuous", purpose_code: "https://pdpp.dev/purpose/personalization",
            source: { id: gmailManifest().source.id, kind: "connector" },
            streams: [{ fields: ["id"], instance_ids: [owner.connectionId], name: "messages" }],
            type: "https://pdpp.dev/data-access",
          }]),
          client_id, code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method: "S256",
          redirect_uri: REDIRECT, response_type: "code", ...(client_display !== undefined && { client_display }),
        }),
      });
      assert.equal(reply.status, 201);
      const { request_uri } = await reply.json() as { request_uri: string };
      const page = await actAs(world, personActor(world, "A"))
        .as("/consent?request_uri=" + encodeURIComponent(request_uri), { headers: { Accept: "text/html" } });
      assert.equal(page.status, 200);
      const approve = async () => {
        const deviceCode = parsePendingConsentRequestUri(request_uri) as string;
        const review = await getPendingConsent(deviceCode, {
          finalizeReview: true, personalScope: { allowUnbound: true, scope: scopeFor(owner.subject) }, subjectId: owner.subject,
        });
        const { grant } = await approveGrant(deviceCode, owner.subject, { approval_review_revision: review?.reviewRevision });
        return (grant as unknown as { client: { client_display?: Record<string, string> } }).client.client_display;
      };
      return { approve, html: page.text };
    };
    const display = (more: Record<string, unknown> = {}) => JSON.stringify({ name: "Inline name", policy_uri: POLICY, tos_uri: TERMS, ...more });

    const nameless = await push("nameless", display({ logo_uri: "https://app.example/logo.png" }));
    assert.match(nameless.html, /Inline name/u);
    assert.match(nameless.html, /href="https:\/\/app\.example\/privacy\?a=1"[^>]*data-approval-app-link="policy"/u);
    assert.match(nameless.html, /data-approval-app-link="terms"/u);
    assert.doesNotMatch(nameless.html, /logo\.png/u, "a logo that only the request names is not used");
    assert.deepEqual(await nameless.approve(), { name: "Inline name", policy_uri: POLICY, tos_uri: TERMS });

    const plain = await push("nameless", display({ policy_uri: "http://app.example/privacy", tos_uri: "javascript:void(0)" }));
    assert.match(plain.html, /Inline name/u);
    assert.doesNotMatch(plain.html, /data-approval-app-link/u);
    assert.equal(await plain.approve(), undefined, "a link that was not shown is not in the permission");

    const named = await push("named", display());
    assert.match(named.html, /Registered name/u);
    assert.doesNotMatch(named.html, /Inline name|app\.example/u, "a request adds nothing to an app that registered a name");

    for (const unreadable of [undefined, "", "not json", "[]", '{"name":7}']) {
      assert.doesNotMatch((await push("nameless", unreadable)).html, /data-approval-app-link/u);
    }
  } finally {
    await world.close();
  }
});

test("the permission of an app described by its own web document keeps only the links the page can show", () => {
  const kept = (links: Record<string, string>) => {
    const grant = { client: { client_id: "https://app.example/client.json" } } as unknown as Parameters<typeof retainClientDisplay>[0];
    retainClientDisplay(grant, {
      metadata: { client_name: "Web app", ...links }, registration_mode: "client_id_metadata_document",
    } as unknown as Parameters<typeof retainClientDisplay>[1], null);
    return (grant as unknown as { client: { client_display?: unknown } }).client.client_display;
  };
  assert.deepEqual(kept({ policy_uri: POLICY, tos_uri: TERMS }), { name: "Web app", policy_uri: POLICY, tos_uri: TERMS });
  assert.deepEqual(kept({ policy_uri: "http://app.example/privacy", tos_uri: "https://user:word@app.example/terms" }), { name: "Web app" });
});
