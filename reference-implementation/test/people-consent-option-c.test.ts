// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import { canReadPendingConsent, getPendingConsent, getPersonalPendingConsent, initiateGrant,
  parsePendingConsentRequestUri } from "../server/auth.ts";
import { getConsentRequestOutcome, getPendingApprovalDetail, listPendingApprovals } from "../server/ref-control.ts";
import { actAs, personActor } from "./helpers/people/actors.ts";
import { gmailManifest, startPeopleWorld } from "./helpers/people/world.ts";
import { scopeFor } from "./helpers/scope-for.ts";

test("the owner's link opens their named request and only finalized review adds it to waiting", async () => {
  const world = await startPeopleWorld();
  try {
    const owner = world.people.A;
    const scope = scopeFor(owner.subject);
    const opts = { allowUnbound: true } as const;
    const { deviceCode, requestUri } = owner.pendingConsent;
    const link = await getPersonalPendingConsent({ deviceCode }, scope, { ...opts, surface: "link" });
    const id = link?.approval_id;
    assert.ok(id, "the owner's app link resolves a real request");
    assert.equal(await getPendingApprovalDetail(id, scope, true), null);
    assert.equal(await getConsentRequestOutcome(id, scope, true), null);
    const actor = actAs(world, personActor(world, "A"));
    const page = await actor.as("/consent?request_uri=" + encodeURIComponent(requestUri), { headers: { Accept: "text/html" } });
    assert.equal(page.status, 200);
    assert.equal(await getPendingApprovalDetail(id, scope, true), null, "looking does not claim the request");

    const finalized = await getPendingConsent(deviceCode, {
      finalizeReview: true, subjectId: owner.subject, personalScope: { ...opts, scope },
    });
    assert.ok(finalized?.reviewRevision);
    const waiting = (await listPendingApprovals(scope, true)).find((item) => item.approval_id === id);
    assert.ok(waiting, "the owner who finalized the review can resume it from waiting");
    assert.equal(waiting.request_uri, null, "waiting contains no app link");
    assert.equal((await getConsentRequestOutcome(id, scope, true))?.state, "waiting");
  } finally {
    await world.close();
  }
});

test("the waiting policy preserves unnamed requests when the caller mode allows them", async () => {
  const world = await startPeopleWorld();
  try {
    const owner = world.people.A;
    const scope = scopeFor(owner.subject);
    const source = gmailManifest().source;
    const staged = await initiateGrant({
      authorization_details: [{
        access_mode: "continuous",
        purpose_code: "https://pdpp.dev/purpose/personalization",
        purpose_description: "A consent fixture without an explicit connection",
        source: { id: source.id, kind: "connector" },
        streams: [{ fields: ["id"], name: "messages" }],
        type: "https://pdpp.dev/data-access",
      }],
      client_id: owner.app.clientId,
    });
    const unnamed = parsePendingConsentRequestUri(staged.request_uri);
    assert.ok(unnamed);
    const named = owner.pendingConsent.deviceCode;
    for (const code of [named, unnamed]) {
      assert.equal(await canReadPendingConsent(code, scope, { allowUnbound: true, surface: "link" }), true);
      assert.equal(await canReadPendingConsent(code, scope, { allowUnbound: "single-person", surface: "waiting" }), false);
    }
    assert.equal(await canReadPendingConsent(named, scope, { allowUnbound: true, surface: "waiting" }), false);
    assert.equal(await canReadPendingConsent(unnamed, scope, { allowUnbound: true, surface: "waiting" }), true);
  } finally {
    await world.close();
  }
});
