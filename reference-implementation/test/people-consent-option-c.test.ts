// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";

import { executeAsConsentDecision } from "../operations/as-consent-decision/index.ts";
import { canReadPendingConsent, getPendingConsent, getPersonalPendingConsent, initiateGrant,
  parsePendingConsentRequestUri, stageOAuthAuthorizationCodeRequest } from "../server/auth.ts";
import { OWNER_CSRF_COOKIE_NAME, OWNER_CSRF_FIELD_NAME, readCsrfTokenFromCookieHeader } from "../server/owner-csrf.ts";
import { getConsentRequestOutcome, getPendingApprovalDetail, listPendingApprovals } from "../server/ref-control.ts";
import { actAs, personActor } from "./helpers/people/actors.ts";
import { gmailManifest, type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { scopeFor } from "./helpers/scope-for.ts";

const postgresUrl = dedicatedPostgresTestUrl(configuredPostgresTestUrl);

/** Each case gets its own two-person world; on PostgreSQL, its own temporary database too. */
async function freshWorld(body: (world: PeopleWorld) => Promise<void>): Promise<void> {
  const run = async (databaseUrl?: string) => {
    const world = await startPeopleWorld(databaseUrl ? { databaseUrl } : {});
    try {
      await body(world);
    } finally {
      await world.close();
    }
  };
  if (!postgresUrl) return run();
  await withTemporaryPostgresDatabase(
    { connectionString: postgresUrl, databaseName: `pdpp_test_consent_${randomBytes(4).toString("hex")}_1` },
    (url) => run(url),
  );
}

test("the owner's link opens their named request and only finalized review adds it to waiting", async () => {
  await freshWorld(async (world) => {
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
  });
});

test("the queue and hosted review show only the current callback for the person and client that own the request", async () => {
  await freshWorld(async (world) => {
    const owner = world.people.A;
    const other = world.people.B;
    const a = actAs(world, personActor(world, "A"));
    const b = actAs(world, personActor(world, "B"));
    const scope = scopeFor(owner.subject);
    const allowUnbound = "single-person";
    const { deviceCode, requestUri } = owner.pendingConsent;
    const review = await getPendingConsent(deviceCode, {
      finalizeReview: true, personalScope: { allowUnbound, scope }, subjectId: owner.subject,
    });
    assert.ok(review?.reviewRevision);
    const row = (await listPendingApprovals(scope, allowUnbound)).find(item => item.client_id === owner.app.clientId);
    assert.ok(row);

    const realHost = "selected-callback.example";
    const otherHost = "different-client.example";
    const queryHost = "query-callback.example";
    const link = "/consent?" + new URLSearchParams({
      request_uri: requestUri, redirect_uri: `https://${queryHost}/callback`,
    });
    const consentHtml = { headers: { Accept: "text/html" } };
    const cases = [
      { clientId: null, target: null, expiresInSeconds: 300, expected: null },
      { clientId: other.app.clientId, target: otherHost, expiresInSeconds: 300, expected: null },
      { clientId: owner.app.clientId, target: realHost, expiresInSeconds: -1, expected: null },
      { clientId: owner.app.clientId, target: realHost, expiresInSeconds: 300, expected: realHost },
    ];
    for (const { clientId, target, expiresInSeconds, expected } of cases) {
      if (clientId && target) {
        await stageOAuthAuthorizationCodeRequest({
          clientId, deviceCode, redirectUri: `https://${target}/callback?private=opaque`,
          state: "secret-state", codeChallenge: "A".repeat(43), codeChallengeMethod: "S256", expiresInSeconds,
        });
      }
      const [ownerQueue, ownerPage, otherQueue, otherPage] = await Promise.all([
        a.as("/_ref/approvals"), a.as(link, consentHtml), b.as("/_ref/approvals"), b.as(link, consentHtml),
      ]);
      assert.equal(ownerQueue.status, 200);
      assert.equal(ownerPage.status, 200);
      assert.equal(otherQueue.status, 200);
      assert.equal(otherPage.status, 404);
      const entries = (ownerQueue.body as { data: { approval_id: string; client: { return_host: string | null } }[] }).data;
      assert.equal(entries.find(entry => entry.approval_id === row.approval_id)?.client?.return_host, expected);

      const expectedCopy = expected ? `After you approve, you go back to ${expected}.` : "No address given.";
      assert.ok(ownerPage.text.includes(expectedCopy), expectedCopy);
      assert.doesNotMatch(ownerPage.text, /different-client\.example|query-callback\.example|private=opaque|secret-state/);
      assert.doesNotMatch(JSON.stringify(ownerQueue.body), /different-client\.example|query-callback\.example|private=opaque|secret-state/);
      assert.ok(!JSON.stringify(otherQueue.body).includes(row.approval_id));
      for (const response of [JSON.stringify(otherQueue.body), otherPage.text]) {
        assert.doesNotMatch(response, /selected-callback\.example|different-client\.example|query-callback\.example/);
      }
    }
  });
});

test("the owner can deny their own pending consent through its link", async () => {
  await freshWorld(async (world) => {
    const owner = world.people.A;
    const actor = actAs(world, personActor(world, "A"));
    const scope = scopeFor(owner.subject);
    const { deviceCode, requestUri } = owner.pendingConsent;
    const readOwnerRequest = () =>
      getPersonalPendingConsent({ deviceCode }, scope, { allowUnbound: true, surface: "link" });
    assert.equal((await readOwnerRequest())?.status, "pending");
    const view = await actor.as("/consent?request_uri=" + encodeURIComponent(requestUri), {
      headers: { Accept: "text/html" },
    });
    assert.equal(view.status, 200);
    const issued = view.headers.getSetCookie()
      .map((cookie) => cookie.split(";")[0])
      .find((cookie) => cookie?.startsWith(OWNER_CSRF_COOKIE_NAME + "="));
    const cookie = [owner.sessionCookie.split("; ").filter((part) =>
      !issued || !part.startsWith(OWNER_CSRF_COOKIE_NAME + "=")).join("; "), issued].filter(Boolean).join("; ");
    const csrf = readCsrfTokenFromCookieHeader(cookie);
    assert.ok(csrf, "the owner form has a CSRF cookie");
    const denied = await actor.as("/consent/deny", {
      method: "POST",
      headers: { Accept: "text/html", Cookie: cookie },
      body: new URLSearchParams({ [OWNER_CSRF_FIELD_NAME]: csrf, request_uri: requestUri }),
    });
    assert.equal(denied.status, 200);
    assert.match(denied.text, /Nothing was shared/);
    assert.equal((await readOwnerRequest())?.status, "denied");
  });
});

test("an unavailable decision selector returns a neutral refusal without any mutation", async () => {
  for (const action of ["approve", "deny"] as const) {
    const calls: string[] = [];
    const approvalId = "fixture-unavailable-selector";
    const outcome = await executeAsConsentDecision({ action, approvalId, requestUri: null }, {
      getPendingConsentByApprovalId: (id) => {
        assert.equal(id, approvalId);
        calls.push("selector");
        return null;
      },
      buildPendingConsentRequestUri: () => assert.fail("must not create a request URI"),
      getPendingFromRequestUri: () => assert.fail("must not resolve a request URI"),
      approveGrant: () => assert.fail("must not approve a grant"),
      denyGrant: () => assert.fail("must not deny a grant"),
    });
    assert.deepEqual(calls, ["selector"]);
    assert.deepEqual(outcome, {
      errorCode: "not_found",
      errorMessage: "No pending consent for approval_id",
      outcome: "failure",
      status: 404,
    });
  }
});

test("the waiting policy preserves unnamed requests when the caller mode allows them", async () => {
  await freshWorld(async (world) => {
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
  });
});

// The cases below are refusals: each must stay closed whatever changes elsewhere.

function formCookie(sessionCookie: string, response: { headers: Headers }): { cookie: string; csrf: string } {
  const issued = response.headers.getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .find((cookie) => cookie?.startsWith(OWNER_CSRF_COOKIE_NAME + "="));
  const cookie = [sessionCookie.split("; ").filter((part) =>
    !issued || !part.startsWith(OWNER_CSRF_COOKIE_NAME + "=")).join("; "), issued].filter(Boolean).join("; ");
  const csrf = readCsrfTokenFromCookieHeader(cookie);
  assert.ok(csrf, "the signed-in person has a CSRF cookie");
  return { cookie, csrf };
}

test("another person opening the owner's link learns nothing of the request and can only end it, until the owner has reviewed it", async () => {
  await freshWorld(async (world) => {
    const owner = world.people.A;
    const scope = scopeFor(owner.subject);
    const { deviceCode, requestUri } = owner.pendingConsent;
    const readOwnerRequest = () => getPersonalPendingConsent({ deviceCode }, scope, { allowUnbound: true, surface: "link" });
    const other = actAs(world, personActor(world, "B"));
    const page = await other.as("/consent?request_uri=" + encodeURIComponent(requestUri), { headers: { Accept: "text/html" } });
    assert.equal(page.status, 200);
    assert.match(page.text, /data-consent-refusal="unmet"/u, "the page can only send them back to the app");
    assert.match(page.text, /from an account you don&#39;t have here|from an account you don't have here/u);
    assert.doesNotMatch(page.text, /\/consent\/(?:review|approve)/u, "nothing on it approves");
    assert.doesNotMatch(page.text, /pending request of a/i, "the request's purpose is not shown");
    assert.doesNotMatch(page.text, /longview/i, "the app is not named");
    const ownerPage = await actAs(world, personActor(world, "A")).as("/consent?request_uri=" + encodeURIComponent(requestUri), { headers: { Accept: "text/html" } });
    assert.equal(ownerPage.status, 200, "control: the owner opens the same link");
    const { cookie, csrf } = formCookie(world.people.B.sessionCookie, page);
    const send = (path: string) => other.as(path, {
      method: "POST",
      headers: { Accept: "text/html", Cookie: cookie },
      body: new URLSearchParams({ [OWNER_CSRF_FIELD_NAME]: csrf, request_uri: requestUri, subject_id: owner.subject }),
    });
    assert.notEqual((await send("/consent/review")).status, 200, "they cannot review it");
    assert.notEqual((await send("/consent/approve")).status, 200, "they cannot allow it");
    assert.equal((await readOwnerRequest())?.status, "pending");

    await getPendingConsent(deviceCode, {
      finalizeReview: true, subjectId: owner.subject, personalScope: { allowUnbound: true, scope },
    });
    assert.notEqual((await send("/consent/deny")).status, 200);
    const again = await other.as("/consent?request_uri=" + encodeURIComponent(requestUri), { headers: { Accept: "text/html" } });
    assert.equal(again.status, 404, "a request the owner has reviewed is theirs alone");
    assert.equal((await readOwnerRequest())?.status, "pending", "the other person's decline changes nothing then");
  });
});

test("a person without the named account ends the request as a decline", async () => {
  await freshWorld(async (world) => {
    const { deviceCode, requestUri } = world.people.A.pendingConsent;
    const other = actAs(world, personActor(world, "B"));
    const page = await other.as("/consent?request_uri=" + encodeURIComponent(requestUri), { headers: { Accept: "text/html" } });
    const { cookie, csrf } = formCookie(world.people.B.sessionCookie, page);
    const declined = await other.as("/consent/deny", {
      method: "POST",
      headers: { Accept: "text/html", Cookie: cookie },
      body: new URLSearchParams({ [OWNER_CSRF_FIELD_NAME]: csrf, request_uri: requestUri }),
    });
    assert.equal(declined.status, 200);
    const row = await getPersonalPendingConsent({ deviceCode }, scopeFor(world.people.B.subject), { allowUnbound: false, surface: "waiting" });
    assert.equal(row?.status, "denied", "it is recorded against the person who declined");
  });
});

test("before review, the owner cannot open, approve or deny a named request by its approval id", async () => {
  await freshWorld(async (world) => {
    const owner = world.people.A;
    const scope = scopeFor(owner.subject);
    const { deviceCode, requestUri } = owner.pendingConsent;
    const readOwnerRequest = () => getPersonalPendingConsent({ deviceCode }, scope, { allowUnbound: true, surface: "link" });
    const id = (await readOwnerRequest())?.approval_id;
    assert.ok(id);
    const actor = actAs(world, personActor(world, "A"));
    const byId = await actor.as("/consent?approval_id=" + encodeURIComponent(id), { headers: { Accept: "text/html" } });
    assert.notEqual(byId.status, 200, "the approval id does not open a link-only request");
    const linkPage = await actor.as("/consent?request_uri=" + encodeURIComponent(requestUri), { headers: { Accept: "text/html" } });
    const { cookie, csrf } = formCookie(owner.sessionCookie, linkPage);
    for (const path of ["/consent/approve", "/consent/deny"]) {
      const reply = await actor.as(path, {
        method: "POST",
        headers: { Accept: "text/html", Cookie: cookie },
        body: new URLSearchParams({ [OWNER_CSRF_FIELD_NAME]: csrf, confirm_reviewed_decision: "1", approval_id: id }),
      });
      assert.notEqual(reply.status, 200, `${path} by approval id is refused`);
      assert.equal((await readOwnerRequest())?.status, "pending", `${path} by approval id changes nothing`);
    }
  });
});

test("a batch naming two people's connections is shown to neither of them", async () => {
  await freshWorld(async (world) => {
    const entry = (connectionId: string) => ({
      access_mode: "continuous", purpose_code: "https://pdpp.dev/purpose/personalization",
      purpose_description: "mixed-owner batch marker",
      source: { id: gmailManifest().source.id, kind: "connector" },
      streams: [{ fields: ["id"], instance_ids: [connectionId], name: "messages" }],
      type: "https://pdpp.dev/data-access",
    });
    const init = await initiateGrant({
      authorization_details: [entry(world.people.A.connectionId), entry(world.people.B.connectionId)],
      client_id: "longview-a",
    } as Parameters<typeof initiateGrant>[0]);
    const code = parsePendingConsentRequestUri(init.request_uri);
    assert.ok(code);
    for (const label of ["A", "B"] as const) {
      const scope = scopeFor(world.people[label].subject);
      assert.equal(await canReadPendingConsent(code, scope, { allowUnbound: true, surface: "link" }), false, `${label} cannot open the link`);
      const listed = await listPendingApprovals(scope, true);
      assert.equal(JSON.stringify(listed).includes("mixed-owner batch marker"), false, `${label}'s waiting list does not show it`);
      const page = await actAs(world, personActor(world, label)).as("/consent?request_uri=" + encodeURIComponent(String(init.request_uri)), { headers: { Accept: "text/html" } });
      assert.match(page.text, /data-consent-refusal="unmet"/u, `${label} can only send it back`);
      assert.equal(page.text.includes("mixed-owner batch marker"), false, `${label} is not told what it asked for`);
    }
  });
});

test("a request that requires one person's data and names another's as optional opens for the first only", async () => {
  await freshWorld(async (world) => {
    const stream = (name: string, connectionId: string, necessity: string) => ({ fields: ["id"], instance_ids: [connectionId], name, necessity });
    const init = await initiateGrant({
      authorization_details: [{
        access_mode: "continuous", purpose_code: "https://pdpp.dev/purpose/personalization",
        purpose_description: "required of one person",
        source: { id: gmailManifest().source.id, kind: "connector" },
        streams: [stream("messages", world.people.A.connectionId, "required"), stream("attachments", world.people.B.connectionId, "optional")],
        type: "https://pdpp.dev/data-access",
      }],
      client_id: "longview-a",
    } as Parameters<typeof initiateGrant>[0]);
    const code = parsePendingConsentRequestUri(init.request_uri);
    assert.ok(code);
    assert.equal(await canReadPendingConsent(code, scopeFor(world.people.A.subject), { allowUnbound: true, surface: "link" }), true);
    assert.equal(await canReadPendingConsent(code, scopeFor(world.people.B.subject), { allowUnbound: true, surface: "link" }), false, "B is not shown it");
  });
});

test("a request for one person's account and one they do not have opens for that person only", async () => {
  await freshWorld(async (world) => {
    const stream = (name: string, connectionId: string) => ({ fields: ["id"], instance_ids: [connectionId], name });
    for (const other of [world.people.B.connectionId, "cin_that_nobody_has"]) {
      const init = await initiateGrant({
        authorization_details: [{
          access_mode: "continuous", purpose_code: "https://pdpp.dev/purpose/personalization",
          purpose_description: "one account of two",
          source: { id: gmailManifest().source.id, kind: "connector" },
          streams: [stream("messages", world.people.A.connectionId), stream("attachments", other)],
          type: "https://pdpp.dev/data-access",
        }],
        client_id: "longview-a",
      } as Parameters<typeof initiateGrant>[0]);
      const page = await actAs(world, personActor(world, "A")).as("/consent?request_uri=" + encodeURIComponent(String(init.request_uri)), { headers: { Accept: "text/html" } });
      const html = page.text;
      assert.equal(page.status, 200);
      assert.match(html, /data-approval-omitted-unavailable/u, "A is told that some data was left out");
      assert.equal(html.includes(other), false, "the page does not name the account");
      if (other !== world.people.B.connectionId) {
        const code = parsePendingConsentRequestUri(init.request_uri);
        assert.ok(code);
        assert.equal(await canReadPendingConsent(code, scopeFor(world.people.B.subject), { allowUnbound: true, surface: "link" }), false, "B has none of the named accounts");
      }
    }
  });
});

test("a request for a source this server does not have says so in plain words and how to go on", async () => {
  await freshWorld(async (world) => {
    const source = "https://registry.pdpp.dev/connectors/not-added-here";
    const { request_uri } = await initiateGrant({
      authorization_details: [{
        access_mode: "continuous", purpose_code: "https://pdpp.dev/purpose/personalization",
        source: { id: source, kind: "connector" },
        streams: [{ fields: ["id"], name: "messages" }],
        type: "https://pdpp.dev/data-access",
      }],
      client_id: "longview-a",
    } as Parameters<typeof initiateGrant>[0]);
    const page = await actAs(world, personActor(world, "A")).as("/consent?request_uri=" + encodeURIComponent(String(request_uri)), { headers: { Accept: "text/html" } });
    assert.equal(page.status, 200);
    assert.match(page.text, /data-consent-refusal="unmet"/u);
    assert.ok(page.text.includes(`It asks for a data source this server doesn’t have: ${source}. If you can add it under Data sources, do that, then start again from the app.`));
    assert.doesNotMatch(page.text, /Unknown source|\{ id/u, "no code on the page");
  });
});

test("a request for several sources this server does not have names them all, on every page that refuses it", async () => {
  await freshWorld(async (world) => {
    const missing = ["https://registry.pdpp.dev/connectors/zebra", "https://registry.pdpp.dev/connectors/aardvark"];
    const detail = (id: string) => ({
      access_mode: "continuous", purpose_code: "https://pdpp.dev/purpose/personalization",
      source: { id, kind: "connector" },
      streams: [{ fields: ["id"], name: "messages" }],
      type: "https://pdpp.dev/data-access",
    });
    const { request_uri } = await initiateGrant({
      authorization_details: [missing[0]!, gmailManifest().source.id, missing[1]!, missing[0]!].map(detail),
      client_id: "longview-a",
    } as Parameters<typeof initiateGrant>[0]);
    const reason = `It asks for data sources this server doesn’t have: ${missing.join(", ")}. If you can add them under Data sources, do that, then start again from the app.`;
    const actor = actAs(world, personActor(world, "A"));
    const opened = await actor.as("/consent?request_uri=" + encodeURIComponent(String(request_uri)), { headers: { Accept: "text/html" } });
    const { cookie, csrf } = formCookie(world.people.A.sessionCookie, opened);
    const reviewed = await actor.as("/consent/review", {
      method: "POST",
      headers: { Accept: "text/html", Cookie: cookie },
      body: new URLSearchParams({ [OWNER_CSRF_FIELD_NAME]: csrf, confirm_reviewed_decision: "1", request_uri: String(request_uri) }),
    });
    for (const page of [opened, reviewed]) {
      assert.equal(page.status, 200);
      assert.match(page.text, /data-consent-refusal="unmet"/u);
      assert.ok(page.text.includes(reason), "every missing source once, in the order of the request");
      assert.doesNotMatch(page.text, /Unknown source|\{ id/u, "no code on the page");
    }
    const program = await actor.as("/consent/review", {
      method: "POST",
      headers: { Accept: "application/json", Cookie: cookie },
      body: new URLSearchParams({ [OWNER_CSRF_FIELD_NAME]: csrf, confirm_reviewed_decision: "1", request_uri: String(request_uri) }),
    });
    assert.ok(program.status >= 400, "a program that asks for JSON is told that it was refused");
    assert.ok((JSON.parse(program.text) as { error?: unknown }).error, "and gets JSON, also when it sends a form");
  });
});

test("optional data from an account the person does not have is left out, and the rest can be allowed", async () => {
  await freshWorld(async (world) => {
    const stream = (name: string, necessity: string, connectionId?: string) => ({
      fields: ["id"], name, necessity, ...(connectionId && { instance_ids: [connectionId] }),
    });
    const stage = (streams: unknown[]) => initiateGrant({
      authorization_details: [{
        access_mode: "continuous", purpose_code: "https://pdpp.dev/purpose/personalization",
        purpose_description: "one optional account",
        source: { id: gmailManifest().source.id, kind: "connector" },
        streams,
        type: "https://pdpp.dev/data-access",
      }],
      client_id: "longview-a",
    } as Parameters<typeof initiateGrant>[0]);
    const open = async (streams: unknown[]) => {
      const { request_uri } = await stage(streams);
      return actAs(world, personActor(world, "A")).as("/consent?request_uri=" + encodeURIComponent(String(request_uri)), { headers: { Accept: "text/html" } });
    };
    for (const absent of [world.people.B.connectionId, "inst_v1_that_nobody_has"]) {
      const page = await open([stream("messages", "required"), stream("attachments", "optional", absent)]);
      assert.equal(page.status, 200);
      assert.match(page.text, /data-approval-omitted-unavailable/u, "A is told that some data was left out");
      assert.equal(page.text.includes(absent), false, "the page does not name the account");
      const refused = await open([stream("messages", "required"), stream("attachments", "required", absent)]);
      assert.match(refused.text, /data-consent-refusal="unmet"/u, "required data they don't have ends the request");
      assert.equal(refused.text.includes(absent), false);
    }
  });
});
