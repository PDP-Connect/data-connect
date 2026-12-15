// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { approvalEndOfDay, HOSTED_SINGLE_USE_TTL_MS } from "@pdpp/display";
import { startOfNextZoneDayMs, zoneDayOfMs } from "@pdpp/display/zone";
import "./helpers/configured-console-origin.ts";
import { randomBytes } from "node:crypto";
import test, { type TestContext } from "node:test";
import { countGrantPackagesForOwner, getGrantPackageAccess } from "../server/auth.ts";
import { canonicalConnectorKey } from "../server/connector-key.ts";
import { encodeHostedMcpSelection, encodeHostedMcpStreamSelection } from "../server/hosted-mcp-selection.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { bindHostedMcpConsentChallenge } from "./helpers/hosted-mcp-consent-challenge.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import {
  appendDecisionDigest,
  buildHostedMcpPickerForm,
  closeServer,
  defaultHostedInstanceId,
  everyPickerConsentSource,
  exchangePackageCode,
  fetchJson,
  fetchPickerConsentModel,
  fetchPickerConsentModelFor,
  introspectAccessToken,
  mustExist,
  pickerConsentAcceptBody,
  pkceChallenge,
  postPickerConsentChallenge,
  publicSourceIdForManifest,
  registerAuthCodeClient,
  registerAuthorizedGithub,
  registerAuthorizedSpotify,
  registerSpotify,
  releasePostgresTestDatabase,
  startOpenTestServer,
  startPickerConsentChallenge,
  stringField,
  type ConnectorManifest,
  type GrantPackageAccess,
  type PickerConsentModel,
  type RegisteredClient,
} from "./hosted-mcp-oauth.fixture.ts";
import { scopeFor } from "./helpers/scope-for.ts";

// Removed with the picker HTML they parsed: `renderedHostedMcpStreamValues`,
// `decisionDigestForRenderedPicker`, `decodeHtmlAttribute`, and
// `visibleTextFromHtml`. Every caller now reads the console's JSON render
// model (see `fetchPickerConsentModel` below), where stream values, the
// decision digest inputs, and owner-visible copy are fields rather than
// markup to scrape.
function renderedHostedMcpPickerErrorText(html: string): string {
  const match = html.match(/<div[^>]*data-hosted-mcp-picker-error[^>]*>([\s\S]*?)<\/div>/);
  return match ? mustExist(match[1], "capture group must exist") : "";
}

// ── "For how long": one posted field, the same grant as the two it replaced ──
//
// The server-drawn approval page used to post `access_mode` and `grant_expiry`
// from two radio groups; it now posts one `grant_duration`. Each choice must
// issue exactly the grant the equivalent old selection issued. The table is
// written out by hand (not read from the server) so it is an independent check.
const DAY_MS = 24 * 60 * 60 * 1000;

const DURATION_CHOICES = [
  // The old page posted the (hidden, default-checked) 90-day expiry with single use; it was ignored.
  { id: "24h", old: { access_mode: "single_use", grant_expiry: "90d" }, digest: { accessMode: "single_use", grantExpiry: "" }, expiresInMs: HOSTED_SINGLE_USE_TTL_MS, mode: "single_use" },
  { id: "90d", old: { access_mode: "continuous", grant_expiry: "90d" }, digest: { accessMode: "continuous", grantExpiry: "90d" }, expiresInMs: 90 * DAY_MS, mode: "continuous" },
  { id: "1y", old: { access_mode: "continuous", grant_expiry: "1y" }, digest: { accessMode: "continuous", grantExpiry: "1y" }, expiresInMs: 365 * DAY_MS, mode: "continuous" },
  { id: "never", old: { access_mode: "continuous", grant_expiry: "never" }, digest: { accessMode: "continuous", grantExpiry: "never" }, expiresInMs: null, mode: "continuous" },
] as const;

async function grantsFromCode(asUrl: string, client: RegisteredClient, verifier: string, location: string | null) {
  const code = mustExist(new URL(mustExist(location, "redirect must carry a Location header")).searchParams.get("code"), "redirect must carry an authorization code");
  const { status, body } = await fetchJson(`${asUrl}/oauth/token`, {
    body: new URLSearchParams({ client_id: client.client_id, code, code_verifier: verifier, grant_type: "authorization_code", redirect_uri: "https://client.example/callback" }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  assert.equal(status, 200);
  const access = mustExist(await getGrantPackageAccess(body.grant_package_id), "package access must exist") as GrantPackageAccess;
  return access.members.map((member) => member.grant);
}

// What a grant is, minus the things that differ between any two approvals.
function grantShape(grant: Record<string, unknown>, approvedAt: number) {
  const { expires_at: expiresAt, ...rest } = grant;
  const volatile = /(^|_)(id|ids|at|nonce|digest|hash|token|package_id)$/;
  const stable = Object.fromEntries(Object.entries(rest).filter(([key]) => !volatile.test(key)));
  return { expiresIn: typeof expiresAt === "string" ? Math.round((Date.parse(expiresAt) - approvedAt) / 60_000) * 60_000 : null, stable };
}

async function approveDirect(asUrl: string, client: RegisteredClient, spotify: ConnectorManifest, tag: string, fields: Partial<Parameters<typeof buildHostedMcpPickerForm>[0]>) {
  const verifier = randomBytes(32).toString("base64url");
  const params = buildHostedMcpPickerForm({
    challenge: pkceChallenge(verifier),
    client,
    sourceSelections: [{ connectorId: spotify.connector_id, streamNames: spotify.streams.map((s) => s.name) }],
    state: tag,
    ...fields,
  });
  const approvedAt = Date.now();
  const response = await exchangePackageCode({ asUrl, client, params });
  assert.equal(response.status, 302, await response.text());
  return (await grantsFromCode(asUrl, client, verifier, response.headers.get("location"))).map((grant) => grantShape(grant, approvedAt));
}

async function approveReviewed(asUrl: string, client: RegisteredClient, spotify: ConnectorManifest, tag: string, fields: Partial<Parameters<typeof buildHostedMcpPickerForm>[0]>) {
  const verifier = randomBytes(32).toString("base64url");
  const params = buildHostedMcpPickerForm({
    challenge: pkceChallenge(verifier),
    client,
    sourceSelections: [{ connectorId: spotify.connector_id, streamNames: spotify.streams.map((s) => s.name) }],
    state: tag,
    ...fields,
  });
  await bindHostedMcpConsentChallenge(asUrl, params);
  const challenge = mustExist(params.get("consent_challenge"), "challenge");
  const model = await fetchPickerConsentModel(asUrl, challenge);
  const nativePage = await fetch(`${asUrl}/oauth/authorize/mcp-package?consent_challenge=${encodeURIComponent(challenge)}&native=1`);
  assert.equal(nativePage.status, 200);
  await nativePage.arrayBuffer();
  // The two-step page has no script, so it carries no decision digest.
  params.delete("decision_digest");
  params.set("decision", "allow");
  params.set("review_digest", model.reviewDigest);
  const approvedAt = Date.now();
  params.set("confirm_reviewed_decision", "1");
  const review = await fetch(`${asUrl}/oauth/authorize/mcp-package`, { body: params.toString(), headers: { "Content-Type": "application/x-www-form-urlencoded" }, method: "POST", redirect: "manual" });
  assert.equal(review.status, 200, "the first step shows the decision and issues nothing");
  const page = await review.text();
  const nonce = mustExist(/name="confirmation_nonce" value="([^"]+)"/.exec(page)?.[1] ?? /value="([^"]+)" name="confirmation_nonce"/.exec(page)?.[1], "a confirmation reference");
  const confirmed = await fetch(`${asUrl}/oauth/authorize/mcp-package/confirm`, {
    body: new URLSearchParams({ confirm_reviewed_decision: "1", confirmation_nonce: nonce, consent_challenge: challenge }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
    redirect: "manual",
  });
  assert.equal(confirmed.status, 302);
  await confirmed.arrayBuffer();
  const issued = await grantsFromCode(asUrl, client, verifier, confirmed.headers.get("location"));
  return { expiresAt: issued[0]?.expires_at, grants: issued.map((grant) => grantShape(grant, approvedAt)), page };
}

async function testDurationChoices(t: TestContext, postgresUrl?: string) {
  const server = await startOpenTestServer(postgresUrl);
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    for (const choice of DURATION_CHOICES) {
      await t.test(`${choice.id}: one field issues what the two old fields issued, on the picker and the two-step path`, async () => {
        const oldFields = { accessMode: choice.old.access_mode, grantExpiry: choice.old.grant_expiry };
        const newFields = { grantDuration: { digestTerms: choice.digest, value: choice.id } };
        const before = await approveDirect(asUrl, client, spotify, `old-${choice.id}`, oldFields);
        const after = await approveDirect(asUrl, client, spotify, `new-${choice.id}`, newFields);
        assert.deepEqual(after, before, "picker: the same grant as the old two fields");
        assert.equal(after[0]?.stable.access_mode, choice.mode);
        assert.equal(after[0]?.expiresIn, choice.expiresInMs === null ? null : Math.round(choice.expiresInMs / 60_000) * 60_000);

        const reviewedBefore = await approveReviewed(asUrl, client, spotify, `rold-${choice.id}`, oldFields);
        const reviewedAfter = await approveReviewed(asUrl, client, spotify, `rnew-${choice.id}`, newFields);
        assert.deepEqual(reviewedAfter.grants, reviewedBefore.grants, "two-step: the same grant as the old two fields");
        assert.deepEqual(reviewedAfter.grants, after, "both paths issue the same grant");
        const text = reviewedAfter.page.replace(/<[^>]+>/g, " ").replace(/\u00a0/gu, " ");
        if (choice.id === "24h") {
          assert.ok(text.includes("For 24 hours."), "the no-script review states the duration before issuance");
          assert.ok(typeof reviewedAfter.expiresAt === "string", "the 24-hour grant has a cutoff once issued");
        } else if (choice.expiresInMs !== null) {
          assert.ok(typeof reviewedAfter.expiresAt === "string", "the continuous grant has a stored cutoff");
          const cutoff = new Intl.DateTimeFormat("en-US", {
            day: "numeric", hour: "numeric", minute: "2-digit", month: "short", timeZone: "UTC", year: "numeric",
          }).format(new Date(reviewedAfter.expiresAt));
          assert.ok(text.includes(`Until ${cutoff} UTC.`), `the review states the stored cutoff ${cutoff} in UTC`);
        } else {
          assert.ok(text.includes("Until you remove it."), "the review states the open-ended grant");
        }
      });
    }

    await t.test("a value outside the four is refused, and nothing is issued", async () => {
      for (const bad of ["", "7d", "custom", "2030-01-01", "ONCE", "single_use", "24h,never"]) {
        const verifier = randomBytes(32).toString("base64url");
        const params = buildHostedMcpPickerForm({
          challenge: pkceChallenge(verifier),
          client,
          grantDuration: { digestTerms: { accessMode: "continuous", grantExpiry: "" }, value: bad },
          sourceSelections: [{ connectorId: spotify.connector_id, streamNames: spotify.streams.map((s) => s.name) }],
          state: `bad-${bad}`,
        });
        const response = await exchangePackageCode({ asUrl, client, params });
        assert.equal(response.status, 400, `"${bad}" must be refused`);
        assert.equal(response.headers.get("location"), null);
        await response.arrayBuffer();
      }
    });

    await t.test("the new field together with either old field is refused, never merged into a longer grant", async () => {
      for (const mix of [
        { accessMode: "continuous" },
        { accessMode: "single_use" },
        { grantExpiry: "never" },
        { grantExpiry: "90d" },
        { accessMode: "continuous", grantExpiry: "never" },
      ]) {
        for (const choice of DURATION_CHOICES) {
          const verifier = randomBytes(32).toString("base64url");
          const params = buildHostedMcpPickerForm({
            challenge: pkceChallenge(verifier),
            client,
            grantDuration: { digestTerms: choice.digest, value: choice.id },
            ...mix,
            sourceSelections: [{ connectorId: spotify.connector_id, streamNames: spotify.streams.map((s) => s.name) }],
            state: `mix-${choice.id}`,
          });
          const response = await exchangePackageCode({ asUrl, client, params });
          assert.equal(response.status, 400, `${JSON.stringify(mix)} with ${choice.id} must be refused`);
          assert.equal(response.headers.get("location"), null);
          await response.arrayBuffer();
        }
      }
    });

    await t.test("a changed length between the two steps cannot ride on the first approval", async () => {
      const verifier = randomBytes(32).toString("base64url");
      const params = buildHostedMcpPickerForm({
        challenge: pkceChallenge(verifier),
        client,
        grantDuration: { digestTerms: { accessMode: "continuous", grantExpiry: "90d" }, value: "90d" },
        sourceSelections: [{ connectorId: spotify.connector_id, streamNames: spotify.streams.map((s) => s.name) }],
        state: "digest-covers-length",
      });
      // The page's own digest was computed for 90 days; posting "never" with it is stale.
      params.set("grant_duration", "never");
      const response = await exchangePackageCode({ asUrl, client, params });
      assert.equal(response.status, 400);
      assert.equal(response.headers.get("location"), null);
      await response.arrayBuffer();
    });

    // Every route that reads the length must see the new field. The console's
    // accept route builds its body from named fields, so it has to carry
    // `grant_duration` through to the same expansion the form route uses.
    async function acceptOnChallenge(tag: string, shape: (model: PickerConsentModel, base: Record<string, unknown>) => Record<string, unknown>) {
      const verifier = randomBytes(32).toString("base64url");
      const challenge = await startPickerConsentChallenge({ asUrl, clientId: client.client_id, codeChallenge: pkceChallenge(verifier), state: tag });
      const model = await fetchPickerConsentModel(asUrl, challenge);
      const chosen = everyPickerConsentSource(model);
      const base = pickerConsentAcceptBody({ chosen, clientId: client.client_id, model });
      const approvedAt = Date.now();
      const response = await postPickerConsentChallenge(asUrl, challenge, "accept", shape(model, { ...base, chosen }));
      return { approvedAt, response, verifier };
    }
    const acceptBody = (model: PickerConsentModel, base: Record<string, unknown>, fields: { accessMode?: string; grantExpiry?: string; digestTerms: { accessMode: string; grantExpiry: string; grantExpiryZone?: string }; duration?: string }) => {
      const chosen = base.chosen as ReturnType<typeof everyPickerConsentSource>;
      const built = pickerConsentAcceptBody({
        chosen, clientId: client.client_id, model, accessMode: fields.digestTerms.accessMode, grantExpiry: fields.digestTerms.grantExpiry,
        ...(fields.digestTerms.grantExpiryZone === undefined ? {} : { grantExpiryZone: fields.digestTerms.grantExpiryZone }),
      });
      delete built.access_mode;
      delete built.grant_expiry;
      if (fields.accessMode !== undefined) built.access_mode = fields.accessMode;
      if (fields.grantExpiry !== undefined) built.grant_expiry = fields.grantExpiry;
      if (fields.duration !== undefined) built.grant_duration = fields.duration;
      return built;
    };

    await t.test("the console's accept route refuses the new field beside either old field, and stores nothing", async () => {
      for (const choice of DURATION_CHOICES) {
        for (const old of [
          { accessMode: choice.old.access_mode, grantExpiry: choice.old.grant_expiry },
          { accessMode: "continuous", grantExpiry: "never" },
          { accessMode: "continuous" },
          { grantExpiry: "never" },
        ]) {
          const before = await countGrantPackagesForOwner(scopeFor("owner_local"));
          // The digest matches the OLD fields, as a client that sent both would compute it.
          const { response } = await acceptOnChallenge(`mix-${choice.id}`, (model, base) =>
            acceptBody(model, base, {
              ...old,
              digestTerms: { accessMode: old.accessMode ?? "continuous", grantExpiry: old.grantExpiry ?? "" },
              duration: choice.id,
            })
          );
          assert.equal(response.status, 400, `${choice.id} with ${JSON.stringify(old)}: ${JSON.stringify(response.body)}`);
          assert.match(String(response.body.error_description), /out of date/);
          assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), before, "nothing is stored");
        }
      }
    });

    for (const choice of DURATION_CHOICES) {
      await t.test(`${choice.id}: the console's accept route issues with the one field what it issues with the two old fields`, async () => {
        const run = async (fields: Parameters<typeof acceptBody>[2]) => {
          const { approvedAt, response, verifier } = await acceptOnChallenge(`acc-${choice.id}`, (model, base) => acceptBody(model, base, fields));
          assert.equal(response.status, 200, `${JSON.stringify(fields)} ${JSON.stringify(response.body)}`);
          return (await grantsFromCode(asUrl, client, verifier, stringField(response.body, "redirect_url"))).map((grant) => grantShape(grant, approvedAt));
        };
        const before = await run({ accessMode: choice.old.access_mode, grantExpiry: choice.old.grant_expiry, digestTerms: { accessMode: choice.old.access_mode, grantExpiry: choice.old.grant_expiry } });
        const after = await run({ duration: choice.id, digestTerms: choice.digest });
        assert.deepEqual(after, before);
        assert.equal(after[0]?.stable.access_mode, choice.mode);
      });
    }

    await t.test("the console's accept route refuses an unknown length", async () => {
      for (const bad of ["7d", "", "once", 24]) {
        const before = await countGrantPackagesForOwner(scopeFor("owner_local"));
        const { response } = await acceptOnChallenge("bad-accept", (model, base) => acceptBody(model, base, { duration: bad as string, digestTerms: { accessMode: "continuous", grantExpiry: "90d" } }));
        assert.equal(response.status, 400, JSON.stringify(bad));
        assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), before);
      }
    });

    // ── "Pick a date": the fifth length, a day the person picks ──
    const dayFromNow = (days: number) => new Date(Date.now() + days * DAY_MS).toISOString().slice(0, 10);
    const pickDay = (date: string) => ({ digestTerms: { accessMode: "continuous", grantExpiry: date }, endDate: date, value: "custom" });
    const issueDirect = async (tag: string, fields: Partial<Parameters<typeof buildHostedMcpPickerForm>[0]>) => {
      const verifier = randomBytes(32).toString("base64url");
      const params = buildHostedMcpPickerForm({
        challenge: pkceChallenge(verifier),
        client,
        sourceSelections: [{ connectorId: spotify.connector_id, streamNames: spotify.streams.map((s) => s.name) }],
        state: tag,
        ...fields,
      });
      return { params, response: await exchangePackageCode({ asUrl, client, params }), verifier };
    };

    await t.test("Pick a date: the saved end is the end of the picked day in UTC, on the picker, the two-step path and the console's accept route", async () => {
      const date = dayFromNow(40);
      const end = `${date}T23:59:59.999Z`;
      const direct = await issueDirect("custom-direct", { grantDuration: pickDay(date) });
      assert.equal(direct.response.status, 302, await direct.response.text());
      const [directGrant] = await grantsFromCode(asUrl, client, direct.verifier, direct.response.headers.get("location"));
      assert.equal(Date.parse(String(directGrant?.expires_at)), Date.parse(end), "picker: the grant ends at the end of the picked day");
      assert.equal(directGrant?.access_mode, "continuous");

      const reviewed = await approveReviewed(asUrl, client, spotify, "custom-reviewed", { grantDuration: pickDay(date) });
      assert.equal(Date.parse(String(reviewed.expiresAt)), Date.parse(end), "two-step: the saved review issues exactly the picked day");
      // No zone (the page without scripts): the review says the day ends in UTC time, and the saved review is the grant.
      const sentence = approvalEndOfDay(date, true);
      assert.ok(reviewed.page.replace(/<[^>]+>/g, " ").includes(sentence), `the review states "${sentence}" before issuance`);

      const { response, verifier } = await acceptOnChallenge("custom-accept", (model, base) => ({
        ...acceptBody(model, base, { digestTerms: pickDay(date).digestTerms, duration: "custom" }),
        grant_end_date: date,
      }));
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const [accepted] = await grantsFromCode(asUrl, client, verifier, stringField(response.body, "redirect_url"));
      assert.equal(Date.parse(String(accepted?.expires_at)), Date.parse(end), "console accept: the same end");
    });

    await t.test("Pick a date with the person's zone: the picker and the console's accept route save the end of the day there", async () => {
      const zone = "Asia/Tokyo";
      const date = zoneDayOfMs(Date.now() + 40 * 86_400_000, zone);
      const end = new Date(startOfNextZoneDayMs(date, zone) - 1).toISOString();
      const zoned = { digestTerms: { accessMode: "continuous", grantExpiry: date, grantExpiryZone: zone }, endDate: date, value: "custom", zone };
      const direct = await issueDirect("custom-zone-direct", { grantDuration: zoned });
      assert.equal(direct.response.status, 302, await direct.response.text());
      const [directGrant] = await grantsFromCode(asUrl, client, direct.verifier, direct.response.headers.get("location"));
      assert.equal(new Date(String(directGrant?.expires_at)).toISOString(), end, "picker: the end of the picked day in Tokyo");

      // The app's page posts the day as grant_expiry with the zone beside it.
      const { response, verifier } = await acceptOnChallenge("custom-zone-accept", (model, base) => ({
        ...acceptBody(model, base, { digestTerms: { accessMode: "continuous", grantExpiry: date, grantExpiryZone: zone } }),
        access_mode: "continuous",
        grant_expiry: date,
        grant_expiry_zone: zone,
      }));
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const [accepted] = await grantsFromCode(asUrl, client, verifier, stringField(response.body, "redirect_url"));
      assert.equal(new Date(String(accepted?.expires_at)).toISOString(), end, "console accept: the same end");

      // The zone is digested: the same day under another zone, or with none, is refused and stores nothing.
      const before = await countGrantPackagesForOwner(scopeFor("owner_local"));
      const unzoned = { digestTerms: zoned.digestTerms, endDate: zoned.endDate, value: zoned.value };
      for (const [tag, grantDuration] of [
        ["paris", { ...zoned, zone: "Europe/Paris" }],
        ["none", unzoned],
        ["unknown", { ...zoned, zone: "Mars/Olympus_Mons" }],
      ] as const) {
        const swapped = await issueDirect(`custom-zone-${tag}`, { grantDuration });
        assert.equal(swapped.response.status, 400, `${tag}: refused`);
        await swapped.response.arrayBuffer();
      }
      assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), before);
    });

    await t.test("Pick a date refuses a missing, past, too distant or unreal day, and a word in place of a day; nothing is issued", async () => {
      for (const bad of [undefined, "", " ", dayFromNow(-1), dayFromNow(6 * 365), "2031-02-30", "90d", "never", "1y"]) {
        const before = await countGrantPackagesForOwner(scopeFor("owner_local"));
        const { response } = await issueDirect(`custom-bad-${bad}`, {
          grantDuration: { digestTerms: { accessMode: "continuous", grantExpiry: bad?.trim() ?? "" }, ...(bad === undefined ? {} : { endDate: bad }), value: "custom" },
        });
        const text = await response.text();
        assert.equal(response.status, 400, `${JSON.stringify(bad)} must be refused`);
        assert.equal(response.headers.get("location"), null);
        if (!bad?.trim() || bad === "90d" || bad === "never" || bad === "1y") {
          assert.ok(text.includes("Choose an end date first."), `${JSON.stringify(bad)}: ${text.slice(0, 200)}`);
        }
        assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), before, "nothing is stored");
      }
      const before = await countGrantPackagesForOwner(scopeFor("owner_local"));
      const { response } = await acceptOnChallenge("custom-accept-bad", (model, base) =>
        acceptBody(model, base, { digestTerms: { accessMode: "continuous", grantExpiry: "" }, duration: "custom" })
      );
      assert.equal(response.status, 400, "console accept: a missing day is refused");
      assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), before);
    });

    await t.test("a day sent with another length is ignored, and a changed day cannot ride on another day's digest", async () => {
      const ignored = await issueDirect("custom-ignored", {
        grantDuration: { digestTerms: { accessMode: "continuous", grantExpiry: "never" }, endDate: dayFromNow(10), value: "never" },
      });
      assert.equal(ignored.response.status, 302, "the chosen length decides; a stray day is not a second answer");
      await ignored.response.arrayBuffer();
      const [grant] = await grantsFromCode(asUrl, client, ignored.verifier, ignored.response.headers.get("location"));
      assert.equal(grant?.expires_at ?? null, null, "Until I remove it");

      const before = await countGrantPackagesForOwner(scopeFor("owner_local"));
      const verifier = randomBytes(32).toString("base64url");
      const params = buildHostedMcpPickerForm({
        challenge: pkceChallenge(verifier),
        client,
        grantDuration: pickDay(dayFromNow(20)),
        sourceSelections: [{ connectorId: spotify.connector_id, streamNames: spotify.streams.map((s) => s.name) }],
        state: "custom-stale",
      });
      params.set("grant_end_date", dayFromNow(400));
      const stale = await exchangePackageCode({ asUrl, client, params });
      assert.equal(stale.status, 400, "the page's digest covers the day");
      await stale.arrayBuffer();
      assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), before);
    });

    await t.test("the two-step confirm refuses the new field and issues nothing, then still honours the saved choice", async () => {
      const verifier = randomBytes(32).toString("base64url");
      const params = buildHostedMcpPickerForm({
        challenge: pkceChallenge(verifier),
        client,
        grantDuration: { digestTerms: { accessMode: "continuous", grantExpiry: "1y" }, value: "1y" },
        sourceSelections: [{ connectorId: spotify.connector_id, streamNames: spotify.streams.map((s) => s.name) }],
        state: "confirm-field",
      });
      await bindHostedMcpConsentChallenge(asUrl, params);
      const challenge = mustExist(params.get("consent_challenge"), "challenge");
      const model = await fetchPickerConsentModel(asUrl, challenge);
      const nativePage = await fetch(`${asUrl}/oauth/authorize/mcp-package?consent_challenge=${encodeURIComponent(challenge)}&native=1`);
      assert.equal(nativePage.status, 200);
      await nativePage.arrayBuffer();
      params.delete("decision_digest");
      params.set("decision", "allow");
      params.set("review_digest", model.reviewDigest);
      params.set("confirm_reviewed_decision", "1");
      const review = await fetch(`${asUrl}/oauth/authorize/mcp-package`, { body: params.toString(), headers: { "Content-Type": "application/x-www-form-urlencoded" }, method: "POST", redirect: "manual" });
      const page = await review.text();
      const nonce = mustExist(/name="confirmation_nonce" value="([^"]+)"/.exec(page)?.[1] ?? /value="([^"]+)" name="confirmation_nonce"/.exec(page)?.[1], "a confirmation reference");
      const before = await countGrantPackagesForOwner(scopeFor("owner_local"));
      const confirm = (extra: Array<[string, string]>) => fetch(`${asUrl}/oauth/authorize/mcp-package/confirm`, {
        body: new URLSearchParams([["confirm_reviewed_decision", "1"], ["confirmation_nonce", nonce], ["consent_challenge", challenge], ...extra]).toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
        redirect: "manual",
      });
      for (const extra of [[["grant_duration", "never"]], [["grant_duration", "1y"]], [["grant_duration", ""]]] as Array<Array<[string, string]>>) {
        const refused = await confirm(extra);
        assert.equal(refused.status, 400, JSON.stringify(extra));
        await refused.arrayBuffer();
      }
      assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), before, "a refused confirm issues nothing");
      const approvedAt = Date.now();
      const confirmed = await confirm([]);
      assert.equal(confirmed.status, 302, "the refusal did not spend the saved decision");
      await confirmed.arrayBuffer();
      const [grant] = await grantsFromCode(asUrl, client, verifier, confirmed.headers.get("location"));
      assert.equal(grantShape(mustExist(grant, "a grant"), approvedAt).expiresIn, Math.round(365 * DAY_MS / 60_000) * 60_000, "it is the saved 1 year");
    });
  } finally {
    await closeServer(server);
    if (postgresUrl) {
      await releasePostgresTestDatabase();
    }
  }
}

test("hosted MCP picker surfaces each row's resolved source kind as a protocol fact (source-kinds:731-743)", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);

    const model = await fetchPickerConsentModelFor({
      asUrl,
      clientId: client.client_id,
      state: "source-kind-render",
    });

    // FIX 3: with every row resolving to the same kind (the common case, and
    // the only case this fixture exercises), the picker stated it once above
    // the list rather than repeating the full sentence on every row.
    // `source.kind` is real protocol, but its audience is the CLIENT. To the
    // owner, "connector" answers a question nobody asked, and because every
    // row resolves to the same kind it distinguished nothing while consuming
    // a badge slot on every row. It stays in the grant and audit record.
    //
    // What moved: the assertion used to read the picker HTML for the absence
    // of the kind badge and the uniform-kind summary line. The render model is
    // the owner-surface contract now, and it carries NO source-kind field at
    // all — the strongest possible form of the same guarantee, since the
    // console cannot render a fact the server never hands it.
    // GAP: this no longer asserts anything about the wording of a kind badge
    // or a uniform-kind summary line, because neither can exist: no field
    // carries `source.kind` to the owner surface. If a future model adds one,
    // this test will not catch its COPY — only its presence, below.
    const source = mustExist(model.sources[0], "the model must publish a source row");
    assert.equal(
      Object.hasOwn(source, "sourceKind"),
      false,
      `no source-kind field reaches the owner surface (server-resolved, spotify.connector_id=${spotify.connector_id})`
    );
    assert.equal(Object.hasOwn(source, "kind"), false, "and not under a shorter name either");
    // The row still carries the owner-facing identity facts it always did, so
    // the absence above is a deliberate omission, not an empty model.
    assert.equal(typeof source.id, "string");
    assert.ok(source.name.length > 0, "the row still names the connector type");
    assert.ok(source.streams.length > 0, "the row still publishes its streams");
  } finally {
    await closeServer(server);
  }
});

test("hosted MCP picker renders collapsed source summaries with per-stream controls", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const github = await registerAuthorizedGithub(asUrl);
    const client = await registerAuthCodeClient(asUrl);

    const model = await fetchPickerConsentModelFor({
      asUrl,
      clientId: client.client_id,
      state: "streams-render-test",
    });

    // The picker groups every stream under its own source, and each stream is
    // individually choosable — that is what made a subset grant possible at
    // all. The grouping used to be `<details class="hosted-ui-option-source">`
    // wrapping `hosted-ui-stream-option` checkboxes; it is now the model's
    // `sources[].streams[]` nesting, which is the same structure with the
    // markup removed.
    assert.ok(model.sources.length >= 2, `both registered sources are published: ${model.sources.length}`);
    const bySelection = new Map(model.sources.map((source) => [source.selectionValue, source]));

    // Every manifest stream must be published as its own choosable entry with
    // owner-readable copy. Nothing is disabled and nothing is pre-checked, so
    // a source cannot be granted while every one of its streams is clear.
    for (const manifest of [spotify, github]) {
      const source = mustExist(
        bySelection.get(
          encodeHostedMcpSelection({
            connectionId: defaultHostedInstanceId(manifest.connector_id),
            connectorId: manifest.connector_id,
          })
        ),
        `the model must publish a row for ${manifest.connector_id}`
      );
      const publishedNames = source.streams.map((stream) => stream.name).sort();
      assert.deepEqual(
        publishedNames,
        manifest.streams.map((stream) => stream.name).sort(),
        `${manifest.connector_id} publishes every manifest stream, no more and no fewer`
      );
      for (const stream of source.streams) {
        assert.equal(stream.selected, false, `${manifest.connector_id}::${stream.name} must not start selected`);
        assert.equal(stream.id, `${source.id}:${stream.name}`, "each stream is addressable under its own source");
        assert.ok(stream.label.length > 0, `${stream.name} must carry an owner-readable label`);
        // The one line about a type is display.detail; none, no line (never the engineers' description).
        assert.equal(typeof stream.sentence, "string", `${stream.name} carries its line, or none`);
        assert.equal(typeof stream.fieldsTotal, "number", `${stream.name} must state how many fields it covers`);
        assert.ok(stream.selectionValue.length > 0, `${stream.name} must carry its own opaque selection value`);
      }
    }

    // GAP: the picker's own selection UI — the collapsed-by-default `<details>`
    // sections, the tri-state parent checkbox and its
    // `data-source-selection-mode="streams"` derivation, the global
    // select-all/clear/expand-all/collapse-all controls and their owner
    // labels, and the absence of per-source select/clear buttons and of prose
    // teaching the checkbox model — is now the console's. None of it can be
    // asserted here: the server hands over facts, and every one of those was a
    // statement about markup or about the browser script that read it. The
    // runtime behaviour of that UI is covered by the console's own suite.
  } finally {
    await closeServer(server);
  }
});

test("hosted MCP picker pre-selects nothing: zero checked sources and zero checked streams on first render", async () => {
  // UAT regression (owner-reported): "Streams should not be selected by
  // default while parent connection is not selected." The existing render
  // test asserts no-checked per known input; this locks the coupled aggregate
  // invariant directly — across the whole picker surface there must be zero
  // selected streams, and therefore no source can be derived as selected.
  // A future change that pre-checks either side (e.g. defaulting one stream
  // on) breaks this single assertion.
  //
  // What moved: the render is the console's, so "checked" is no longer an
  // HTML attribute to count. The server states the default explicitly, as
  // `selected` on every published stream, and the source's selected state is
  // derived from its streams exactly as before — so zero selected streams
  // still means zero selected sources.
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    await registerAuthorizedSpotify(asUrl);
    await registerAuthorizedGithub(asUrl);
    const client = await registerAuthCodeClient(asUrl);

    const model = await fetchPickerConsentModelFor({
      asUrl,
      clientId: client.client_id,
      state: "nothing-preselected",
    });

    // The model must actually contain pickable sources and streams, otherwise
    // "zero selected" would pass vacuously.
    const streams = model.sources.flatMap((source) => source.streams);
    assert.ok(model.sources.length >= 2, `model must contain the registered sources: ${model.sources.length}`);
    assert.ok(streams.length >= 2, `model must contain streams to choose from: ${streams.length}`);

    const selectedStreams = streams.filter((stream) => stream.selected);
    assert.equal(selectedStreams.length, 0, "no stream may be selected on first render");
    // GAP: there is no longer a separate source-level "selected" flag to
    // assert. Source selection is derived from stream selection (see
    // `buildChallengeApprovalBody`, which resolves a source only when its id
    // is submitted alongside its chosen streams), so zero selected streams is
    // the whole of the invariant the server can state.
    for (const source of model.sources) {
      assert.equal(
        Object.hasOwn(source, "selected"),
        false,
        "a source carries no independent selected state to pre-set"
      );
    }
  } finally {
    await closeServer(server);
  }
});

test("POST /oauth/authorize/mcp-package narrows the child grant to the submitted stream subset", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const github = await registerAuthorizedGithub(asUrl);
    const client = await registerAuthCodeClient(asUrl);

    const verifier = randomBytes(32).toString("base64url");
    const state = "streams-narrow";
    const challenge = pkceChallenge(verifier);

    // Owner approves both connectors but narrows each one. The picker is
    // free-form: any subset of source-enabled streams may be submitted.
    const params = buildHostedMcpPickerForm({
      challenge,
      client,
      sourceSelections: [
        {
          connectorId: spotify.connector_id,
          streamNames: ["saved_tracks"],
        },
        {
          connectorId: github.connector_id,
          streamNames: ["repositories"],
        },
      ],
      state,
    });

    const approveResp = await exchangePackageCode({ asUrl, client, params });
    assert.equal(approveResp.status, 302);
    const callback = new URL(mustExist(approveResp.headers.get("location"), "redirect must carry a Location header"));
    const code = mustExist(callback.searchParams.get("code"), "redirect must carry an authorization code");
    assert.ok(code);

    const { status, body } = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        code,
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: "https://client.example/callback",
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(status, 200);
    const packageId = body.grant_package_id;
    assert.ok(packageId, "narrowed approval still issues a package-bound token");

    // Inspect the persisted child grants. `getGrantPackageAccess` returns
    // members ordered by `added_at, grant_id` — i.e. spotify first because
    // the picker emits selections in iteration order — but we MUST NOT rely
    // on that ordering. Sort by connector instead.
    const access = mustExist(await getGrantPackageAccess(packageId), "package access must exist") as GrantPackageAccess;
    assert.ok(access, "package is retrievable after issuance");
    assert.equal(access.members.length, 2);
    const byConnector = new Map(
      access.members.map((member) => [canonicalConnectorKey(member.grant.source.id), member])
    );
    const spotifyChild = byConnector.get(spotify.connector_id);
    const githubChild = byConnector.get(github.connector_id);
    assert.ok(spotifyChild && githubChild, "one child per approved connector");

    const spotifyStreamNames = spotifyChild.grant.streams.map((s) => s.name).sort();
    const githubStreamNames = githubChild.grant.streams.map((s) => s.name).sort();
    assert.deepEqual(spotifyStreamNames, ["saved_tracks"], "spotify child carries only the approved stream");
    assert.deepEqual(githubStreamNames, ["repositories"], "github child carries exactly the approved subset");

    // Defense-in-depth: the manifest declares more streams than what the
    // owner approved, so the picker MUST NOT have silently widened the
    // grant. Compare against the manifest itself rather than reasserting
    // the literal list above.
    const spotifyManifestStreamNames = spotify.streams.map((s) => s.name);
    const githubManifestStreamNames = github.streams.map((s) => s.name);
    assert.ok(
      spotifyManifestStreamNames.length > spotifyStreamNames.length,
      "spotify manifest declares more streams than the owner approved"
    );
    assert.ok(
      githubManifestStreamNames.length > githubStreamNames.length,
      "github manifest declares more streams than the owner approved"
    );
  } finally {
    await closeServer(server);
  }
});

test("POST /oauth/authorize/mcp-package preserves the wildcard when every stream is submitted", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);

    const verifier = randomBytes(32).toString("base64url");
    const state = "streams-wildcard";
    const challenge = pkceChallenge(verifier);

    // Submit every stream the manifest declares. This is the explicit
    // "use all streams" path.
    const params = buildHostedMcpPickerForm({
      challenge,
      client,
      sourceSelections: [
        {
          connectorId: spotify.connector_id,
          streamNames: spotify.streams.map((stream) => stream.name),
        },
      ],
      state,
    });

    const approveResp = await exchangePackageCode({ asUrl, client, params });
    assert.equal(approveResp.status, 302);
    const code = mustExist(
      new URL(mustExist(approveResp.headers.get("location"), "redirect must carry a Location header")).searchParams.get(
        "code"
      ),
      "redirect must carry an authorization code"
    );
    const { status, body } = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        code,
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: "https://client.example/callback",
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(status, 200);
    const packageId = stringField(body, "grant_package_id");
    const access = mustExist(await getGrantPackageAccess(packageId), "package access must exist") as GrantPackageAccess;
    assert.equal(access.members.length, 1);
    const child = mustExist(access.members[0], "package must carry one member");
    const grantedNames = new Set(child.grant.streams.map((s) => s.name));
    for (const stream of spotify.streams) {
      assert.ok(grantedNames.has(stream.name), `child grant must include ${stream.name} when no narrowing happened`);
    }
    assert.equal(grantedNames.size, spotify.streams.length, "child grant must not include extra streams");
  } finally {
    await closeServer(server);
  }
});

test("POST /oauth/authorize/mcp-package renders picker error when a selected source has no streams", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const github = await registerAuthorizedGithub(asUrl);
    const client = await registerAuthCodeClient(asUrl);

    const verifier = randomBytes(32).toString("base64url");
    const state = "streams-partial-drop";
    const challenge = pkceChallenge(verifier);

    // Owner selected spotify but left every stream inside it unchecked. github
    // keeps a single stream. The AS must not silently drop the selected
    // spotify source because that hides ambiguous owner intent.
    const params = buildHostedMcpPickerForm({
      challenge,
      client,
      sourceSelections: [
        { connectorId: spotify.connector_id, streamNames: [] },
        { connectorId: github.connector_id, streamNames: ["commits"] },
      ],
      state,
    });

    const resp = await exchangePackageCode({ asUrl, client, params });
    assert.equal(resp.status, 400);
    assert.match(resp.headers.get("content-type") || "", /text\/html/);
    const html = await resp.text();
    assert.match(html, /An app wants to read/);
    assert.match(html, /Choose data from/i);
    assert.match(html, /data-hosted-mcp-picker-error/);
    assert.match(html, /class="hosted-ui-error hosted-ui-picker-error"/);
  } finally {
    await closeServer(server);
  }
});

test("POST /oauth/authorize/mcp-package renders picker error when every selected source has zero streams", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const github = await registerAuthorizedGithub(asUrl);
    const client = await registerAuthCodeClient(asUrl);

    const verifier = randomBytes(32).toString("base64url");
    const state = "streams-all-empty";
    const challenge = pkceChallenge(verifier);

    const params = buildHostedMcpPickerForm({
      challenge,
      client,
      sourceSelections: [
        { connectorId: spotify.connector_id, streamNames: [] },
        { connectorId: github.connector_id, streamNames: [] },
      ],
      state,
    });

    const resp = await exchangePackageCode({ asUrl, client, params });
    assert.equal(resp.status, 400);
    const html = await resp.text();
    // Error names the affected sources by manifest display name. It MUST
    // NOT leak a raw registry URL or a cin_ id. Scope the leak checks to the
    // error banner: the re-rendered picker page legitimately echoes the
    // client redirect_uri as a hidden OAuth input.
    assert.match(html, /Choose data from each selected source, or clear the source\./);
    const errorText = renderedHostedMcpPickerErrorText(html).toLowerCase();
    assert.equal(errorText.includes("https://"), false, "error message MUST NOT leak registry URLs");
    assert.equal(errorText.includes("cin_"), false, "error message MUST NOT leak raw connection ids");
  } finally {
    await closeServer(server);
  }
});

test("POST /oauth/authorize/mcp-package reports declared zero-eligible streams and creates no package", async () => {
  // Production regression (owner-reported 2026-08-23, and again 2026-08-30 as
  // "the consent picker shows streams the owner does not have"): approving a
  // source whose declared stream has no installed connector instance
  // detonated the whole authorize flow with `statusCode: 500` — Fastify's
  // default error handler, meaning `CoreSourceAuthorizationError` escaped
  // every route-level catch. The 2026-08-30 root cause went one layer
  // shallower: the picker itself rendered a selectable row for a connector
  // the owner never connected (`buildConnectorPickerRows` iterated the whole
  // registered-connector catalog, not owner holdings), so a legitimate
  // "select all" over what the picker offered could submit a source with zero
  // eligible instances. `accumulateSourceEntry` now rejects any selection
  // naming a connector with zero active bindings before it ever reaches the
  // grant engine, so this either can't happen from the real picker anymore,
  // or — for a stale/forged submission — fails fast with a plain 4xx instead
  // of the grant engine's `source.authorization_details_invalid` blowing up
  // the whole multi-source package.
  //
  // `registerSpotify` (unlike `registerAuthorizedSpotify`) registers the
  // connector manifest WITHOUT seeding any connector instance — this is the
  // "zero eligible instance" condition exactly as production hit it, now
  // exercised as a stale/forged picker submission rather than the picker's
  // own offering.
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);

    const verifier = randomBytes(32).toString("base64url");
    const state = "zero-eligible-instances";
    const challenge = pkceChallenge(verifier);

    const packageCountBefore = await countGrantPackagesForOwner(scopeFor("owner_local"));
    const params = buildHostedMcpPickerForm({
      challenge,
      client,
      sourceSelections: [{ connectorId: spotify.connector_id, streamNames: ["saved_tracks", "archive_jobs"] }],
      state,
    });

    const resp = await exchangePackageCode({ asUrl, client, params });
    const bodyText = await resp.text();

    assert.ok(
      resp.status >= 400 && resp.status < 500,
      `zero-eligible-instance approval must return an actionable 4xx, not ${resp.status}: ${bodyText}`
    );

    let body: Record<string, unknown>;
    try {
      body = JSON.parse(bodyText);
    } catch {
      assert.fail(`expected a structured JSON error envelope, got: ${bodyText}`);
    }

    assert.equal(body.error, "invalid_request");
    assert.match(
      String(body.error_description),
      /no active connection/i,
      `error must name the connector as having no active connection, got: ${JSON.stringify(body)}`
    );
    assert.deepEqual(
      body.streams,
      ["saved_tracks"],
      "the structured envelope names the declared zero-eligible stream, not a submitted undeclared stream"
    );
    assert.equal(
      await countGrantPackagesForOwner(scopeFor("owner_local")),
      packageCountBefore,
      "a rejected zero-eligible submission must not create a package"
    );
  } finally {
    await closeServer(server);
  }
});

test("POST /oauth/authorize/mcp-package still rejects an ambiguous omitted-instance_ids selection (>1 eligible instance)", async () => {
  // Safety-property regression guard: the fix for the zero-eligible-instance
  // case above must NOT weaken this genuinely-ambiguous case. When a stream
  // has MORE THAN ONE eligible instance and the request omits instance_ids,
  // resolveCoreEligibleInstanceIds must still fail — the owner must
  // disambiguate. This must keep failing with an actionable 4xx (it already
  // did before the fix; this only guards against regression).
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerSpotify(asUrl);
    // Seed two active instances for the same connector so eligible.size > 1.
    const now = new Date().toISOString();
    const instanceStore = createSqliteConnectorInstanceStore();
    await Promise.all(
      ["a", "b"].map((suffix) => {
        const connectorInstanceId = `cin_hosted_${spotify.connector_id}_${suffix}`;
        return instanceStore.upsert({
          connectorId: spotify.connector_id,
          connectorInstanceId,
          createdAt: now,
          displayName: `${spotify.connector_id} test account ${suffix}`,
          ownerSubjectId: "owner_local",
          sourceBinding: { fixture: connectorInstanceId },
          sourceBindingKey: connectorInstanceId,
          sourceKind: "account",
          status: "active",
          updatedAt: now,
        });
      })
    );
    const client = await registerAuthCodeClient(asUrl);

    const verifier = randomBytes(32).toString("base64url");
    const state = "ambiguous-multi-instance";
    const challenge = pkceChallenge(verifier);

    const params = buildHostedMcpPickerForm({
      challenge,
      client,
      sourceSelections: [{ connectorId: spotify.connector_id, streamNames: ["saved_tracks"] }],
      state,
    });

    const resp = await exchangePackageCode({ asUrl, client, params });
    const bodyText = await resp.text();
    assert.ok(
      resp.status >= 400 && resp.status < 500,
      `ambiguous multi-instance approval must still be rejected with a 4xx, not ${resp.status}: ${bodyText}`
    );
    assert.notEqual(resp.status, 500, "ambiguity guard must not regress to a 500");
  } finally {
    await closeServer(server);
  }
});

test("POST /oauth/authorize/mcp-package renders picker error when streams are submitted without a source", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const github = await registerAuthorizedGithub(asUrl);
    const client = await registerAuthCodeClient(asUrl);

    const verifier = randomBytes(32).toString("base64url");
    const challenge = pkceChallenge(verifier);
    const params = new URLSearchParams();
    params.append("client_id", client.client_id);
    params.append("redirect_uri", "https://client.example/callback");
    params.append("response_type", "code");
    params.append("state", "streams-without-source");
    params.append("code_challenge", challenge);
    params.append("code_challenge_method", "S256");
    params.append(
      "stream",
      encodeHostedMcpStreamSelection({
        connectionId: null,
        connectorId: spotify.connector_id,
        streamName: "saved_tracks",
      })
    );
    params.append(
      "stream",
      encodeHostedMcpStreamSelection({
        connectionId: null,
        connectorId: github.connector_id,
        streamName: "repositories",
      })
    );

    const resp = await exchangePackageCode({ asUrl, client, params });
    assert.equal(resp.status, 400);
    assert.match(resp.headers.get("content-type") || "", /text\/html/);
    const html = await resp.text();

    assert.match(html, /An app wants to read/);
    assert.match(html, /data-hosted-mcp-picker-error/);
    assert.match(html, /Tick at least one data source\./);
    assert.equal(
      html.includes('{"error"'),
      false,
      "ordinary picker validation should not fall through to the raw JSON OAuth error page"
    );
  } finally {
    await closeServer(server);
  }
});

test("POST /oauth/authorize/mcp-package ignores stream entries whose source was not also selected", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const github = await registerAuthorizedGithub(asUrl);
    const client = await registerAuthCodeClient(asUrl);

    const verifier = randomBytes(32).toString("base64url");
    const state = "streams-orphan";
    const challenge = pkceChallenge(verifier);

    const params = new URLSearchParams();
    params.append("client_id", client.client_id);
    params.append("redirect_uri", "https://client.example/callback");
    params.append("response_type", "code");
    params.append("state", state);
    params.append("code_challenge", challenge);
    params.append("code_challenge_method", "S256");
    // Only spotify's source checkbox is submitted. The picker would have
    // also submitted github's stream entries if the owner clicked them
    // before unchecking the source; the AS MUST ignore orphan streams so a
    // stale stream toggle cannot smuggle authority into a deselected
    // source.
    params.append(
      "selection",
      encodeHostedMcpSelection({
        connectionId: null,
        connectorId: spotify.connector_id,
      })
    );
    params.append(
      "stream",
      encodeHostedMcpStreamSelection({
        connectionId: null,
        connectorId: spotify.connector_id,
        streamName: "saved_tracks",
      })
    );
    params.append(
      "stream",
      encodeHostedMcpStreamSelection({
        connectionId: null,
        connectorId: github.connector_id,
        streamName: "repositories",
      })
    );
    // The digest binds what the server RESOLVES, which is spotify alone —
    // the orphaned github stream is dropped before it can become a grant, so
    // it must not appear in the decision the owner is bound to either.
    appendDecisionDigest(params, {
      clientId: client.client_id,
      sources: [{ connectionId: null, connectorId: spotify.connector_id, streamNames: ["saved_tracks"] }],
    });

    const approveResp = await exchangePackageCode({ asUrl, client, params });
    assert.equal(approveResp.status, 302);
    const code = mustExist(
      new URL(mustExist(approveResp.headers.get("location"), "redirect must carry a Location header")).searchParams.get(
        "code"
      ),
      "redirect must carry an authorization code"
    );
    const { status, body } = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        code,
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: "https://client.example/callback",
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(status, 200);
    const access = mustExist(
      await getGrantPackageAccess(body.grant_package_id),
      "package access must exist"
    ) as GrantPackageAccess;
    assert.equal(access.members.length, 1, "orphan stream entries MUST NOT create a child grant");
    assert.equal(
      mustExist(access.members[0], "package must carry one member").grant.source.id,
      publicSourceIdForManifest(spotify)
    );
  } finally {
    await closeServer(server);
  }
});

// ─── Access-mode narrowing ──────────────────────────────────────────────────
// The hosted MCP picker exposes one package-level access-mode radio that
// applies the chosen mode (`continuous` default, `single_use` opt-in) to every
// child grant in the package. The picker:
//   - renders both options with `continuous` pre-selected so the no-action
//     default preserves prior behavior;
//   - the picker copy is honest that the page does NOT set a retention limit
//     for data the app saves after reading from the owner's server;
//   - submitting `access_mode=single_use` narrows every child grant in the
//     package to single_use without any other change to the form;
//   - submitting `access_mode=continuous` (or omitting the field) keeps every
//     child grant continuous;
//   - submitting any other value returns a typed `invalid_request` envelope
//     and issues no grants;
//   - `grant.issued` spine events for every child grant record the resolved
//     access mode, stream names, and an explicit `retention: null` so the
//     operator dashboard can tell narrowed grants from wildcard ones without
//     re-deriving the picker submission and can see that no retention limit
//     was encoded.

test("hosted MCP picker renders an access-mode radio with continuous default and surfaces the retention caveat", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);

    const model = await fetchPickerConsentModelFor({
      asUrl,
      clientId: client.client_id,
      state: "access-mode-render",
    });

    // What moved: the radio group is the console's markup now, so the default
    // and the vocabulary are asserted where the server states them — on the
    // model, which is also exactly what the accept route validates against.
    assert.equal(model.accessMode.value, "continuous", "continuous is the default access mode");
    assert.ok(
      model.accessMode.supported.includes("continuous"),
      `continuous must be offered: ${model.accessMode.supported.join(", ")}`
    );
    assert.ok(
      model.accessMode.supported.includes("single_use"),
      `single_use must be offered as the narrowing option: ${model.accessMode.supported.join(", ")}`
    );

    // Retention copy honesty: the model must not promise an owner-narrowable
    // retention knob, must not advertise the off-spec `client_policy`
    // classification, and must state the real server-generated retention bound
    // (request-params:726) rather than the old "no time limit" disclaimer,
    // which was accurate only before any retention policy existed.
    assert.equal(typeof model.retention, "string");
    assert.ok(model.retention.length > 0, "retention must be a rendered sentence, not empty");
    assert.equal(
      model.retention.includes("client-policy retention"),
      false,
      "retention must not assert the legacy client-policy phrase"
    );
    assert.equal(
      model.retention.includes("client_policy"),
      false,
      "retention must not surface the off-spec retention.classification value"
    );
    // The page told the owner "data it reads is deleted within 90 days". Read
    // plainly, the subject is what the APP does — a promise the client never
    // made and this server cannot cause (spec-core.md:948, :951). No feature
    // makes that sentence true, so the fix is to state the absence.
    assert.match(
      model.retention,
      /did not say how long it keeps the data it receives\./,
      "retention must state the absence of a commitment, naming the app"
    );
    assert.doesNotMatch(
      model.retention,
      /deleted within 90\s*days/i,
      "the server must never tell the owner the client deletes their data on a schedule it never accepted"
    );
    // GAP: the authorship CLASSES are gone from this assertion. The server
    // used to prove structurally that retention rendered under
    // `data-authorship="manifest"` and never inside the
    // `data-authorship="protocol"` ("Streams and access mode your server will
    // enforce") block. The model carries `retention` and `accessMode` as
    // separate top-level fields, which keeps them from being conflated, but
    // marking retention as a recipient commitment PDPP does not enforce
    // (spec-core.md:951) is now the console's responsibility and is not
    // asserted here.
    assert.notEqual(
      model.retention,
      String(model.accessMode.value),
      "retention and access mode remain distinct facts, not one merged claim"
    );
  } finally {
    await closeServer(server);
  }
});

test("POST /oauth/authorize/mcp-package narrows every child grant to single_use when the picker submits it", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const github = await registerAuthorizedGithub(asUrl);
    const client = await registerAuthCodeClient(asUrl);

    const verifier = randomBytes(32).toString("base64url");
    const state = "access-mode-single-use";
    const challenge = pkceChallenge(verifier);

    const params = buildHostedMcpPickerForm({
      accessMode: "single_use",
      challenge,
      client,
      sourceSelections: [
        { connectorId: spotify.connector_id, streamNames: spotify.streams.map((s) => s.name) },
        { connectorId: github.connector_id, streamNames: github.streams.map((s) => s.name) },
      ],
      state,
    });

    const approvedAfter = Date.now();
    const approveResp = await exchangePackageCode({ asUrl, client, params });
    const approvedBefore = Date.now();
    assert.equal(approveResp.status, 302);
    const code = mustExist(
      new URL(mustExist(approveResp.headers.get("location"), "redirect must carry a Location header")).searchParams.get(
        "code"
      ),
      "redirect must carry an authorization code"
    );

    const { status, body } = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        code,
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: "https://client.example/callback",
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(status, 200);
    assert.equal(body.refresh_token, undefined, "a package containing single_use grants never issues refresh tokens");
    assert.equal(body.expires_in, undefined, "the response omits expires_in when the package bearer has no expiry");
    const introspection = await introspectAccessToken(asUrl, stringField(body, "access_token"));
    assert.equal(introspection.active, true);
    assert.equal(Object.hasOwn(introspection, "exp"), false, "introspection omits exp when storage has no expiry");
    const access = mustExist(
      await getGrantPackageAccess(body.grant_package_id),
      "package access must exist"
    ) as GrantPackageAccess;
    assert.equal(access.members.length, 2);
    for (const member of access.members) {
      const expiresAt = Date.parse(stringField(member.grant, "expires_at"));
      assert.ok(expiresAt >= approvedAfter + HOSTED_SINGLE_USE_TTL_MS);
      assert.ok(expiresAt <= approvedBefore + HOSTED_SINGLE_USE_TTL_MS);
      assert.equal(
        member.grant.access_mode,
        "single_use",
        `child grant for ${member.grant.source.id} must be single_use when picker submits single_use`
      );
    }
  } finally {
    await closeServer(server);
  }
});

test("POST /oauth/authorize/mcp-package defaults every child grant to continuous when access_mode is absent", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);

    const verifier = randomBytes(32).toString("base64url");
    const state = "access-mode-default";
    const challenge = pkceChallenge(verifier);

    // Omit `accessMode` from the helper → no `access_mode` field on the form.
    // This is the "stale picker / no radio submitted" path.
    const params = buildHostedMcpPickerForm({
      challenge,
      client,
      sourceSelections: [{ connectorId: spotify.connector_id, streamNames: spotify.streams.map((s) => s.name) }],
      state,
    });

    const approveResp = await exchangePackageCode({ asUrl, client, params });
    assert.equal(approveResp.status, 302);
    const code = mustExist(
      new URL(mustExist(approveResp.headers.get("location"), "redirect must carry a Location header")).searchParams.get(
        "code"
      ),
      "redirect must carry an authorization code"
    );

    const { status, body } = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        code,
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: "https://client.example/callback",
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(status, 200);
    const access = mustExist(
      await getGrantPackageAccess(body.grant_package_id),
      "package access must exist"
    ) as GrantPackageAccess;
    assert.equal(access.members.length, 1);
    assert.equal(
      mustExist(access.members[0], "package must carry one member").grant.access_mode,
      "continuous",
      "missing access_mode must default to continuous (prior baseline)"
    );
  } finally {
    await closeServer(server);
  }
});

test("POST /oauth/authorize/mcp-package rejects an unsupported access_mode value without issuing grants", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);

    const verifier = randomBytes(32).toString("base64url");
    const state = "access-mode-bad";
    const challenge = pkceChallenge(verifier);

    const params = buildHostedMcpPickerForm({
      accessMode: "forever",
      challenge,
      client,
      sourceSelections: [{ connectorId: spotify.connector_id, streamNames: spotify.streams.map((s) => s.name) }],
      state,
    });

    params.set("confirm_reviewed_decision", "1");
    const approveResp = await fetch(`${asUrl}/oauth/authorize/mcp-package`, {
      body: params.toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
      redirect: "manual",
    });
    assert.equal(approveResp.status, 400);
    const errorBody = (await approveResp.json()) as Record<string, unknown>;
    assert.equal(errorBody.error, "invalid_request");
    assert.match(stringField(errorBody, "error_description"), /access_mode/);
  } finally {
    await closeServer(server);
  }
});

test("the server-drawn page's four lengths issue the grants the old two groups issued (SQLite)", (t) => testDurationChoices(t));

test("the server-drawn page's four lengths issue the grants the old two groups issued (PostgreSQL)", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, (t) => testDurationChoices(t, configuredPostgresTestUrl));


test("hosted MCP child-grant grant.issued spine event records access_mode, stream_names, and the server-generated retention bound", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);

    const verifier = randomBytes(32).toString("base64url");
    const state = "access-mode-spine-event";
    const challenge = pkceChallenge(verifier);

    const params = buildHostedMcpPickerForm({
      accessMode: "single_use",
      challenge,
      client,
      sourceSelections: [
        // Narrow streams to a subset so the test can verify stream_names
        // surfaces narrowing as well.
        { connectorId: spotify.connector_id, streamNames: ["saved_tracks"] },
      ],
      state,
    });

    const approveResp = await exchangePackageCode({ asUrl, client, params });
    assert.equal(approveResp.status, 302);
    const code = mustExist(
      new URL(mustExist(approveResp.headers.get("location"), "redirect must carry a Location header")).searchParams.get(
        "code"
      ),
      "redirect must carry an authorization code"
    );
    const { status, body } = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        code,
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: "https://client.example/callback",
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(status, 200);
    const access = mustExist(
      await getGrantPackageAccess(body.grant_package_id),
      "package access must exist"
    ) as GrantPackageAccess;
    const childGrantId = mustExist(access.members[0], "package must carry one member").grant.grant_id as string;

    // Owner-session middleware is a no-op when `ownerAuthPassword: ''`
    // (see `startOpenTestServer`), so the timeline read here matches the
    // existing security-auth-surfaces fixtures: anonymous fetch, envelope
    // exposes spine events under `.data`.
    const { status: timelineStatus, body: timeline } = await fetchJson(
      `${asUrl}/_ref/grants/${encodeURIComponent(childGrantId)}/timeline`
    );
    assert.equal(timelineStatus, 200);
    const timelineEvents = timeline.data as Record<string, unknown>[];
    const issuedEvent = mustExist(
      timelineEvents.find((e) => e.event_type === "grant.issued"),
      "child grant timeline must contain a grant.issued event"
    );
    const issuedEventData = issuedEvent.data as Record<string, unknown>;
    assert.equal(issuedEventData.access_mode, "single_use");
    assert.deepEqual(issuedEventData.stream_names, ["saved_tracks"]);
    // Retention is a commitment BY THE RECIPIENT (spec-core.md:951), and a
    // hosted-MCP request carries no `authorization_details` at all — the
    // client has declared none. The picker used to write a hardcoded
    // `{ max_duration: "P90D", on_expiry: "delete" }` into every grant,
    // recording as ChatGPT's commitment a promise ChatGPT never made and this
    // server cannot enforce (:948 — PDPP does not retroactively reach into
    // client-side data stores). The grant must now record no recipient
    // commitment, because there is none.
    assert.equal(
      issuedEventData.retention ?? null,
      null,
      "no retention may be written into a grant as the client's commitment when the client declared none"
    );
  } finally {
    await closeServer(server);
  }
});
