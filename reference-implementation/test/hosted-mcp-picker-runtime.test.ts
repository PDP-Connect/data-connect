// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Runtime DOM regression coverage for the hosted MCP consent picker.
//
// Every other picker test asserts the rendered HTML/markup or the server-side
// POST outcome. None of them RUN the inline picker `<script>`. That left a real
// gap: the picker's interaction model (collapse-by-default, derive-source-from-
// streams, single-stream selection, client-side submit validation, bulk
// controls) lived entirely in browser JS that no test exercised, so a
// regression in that script would pass the whole suite while reproducing the
// exact symptoms a human reported in live UAT:
//
//   - all sources expanded by default
//   - nothing selected, yet every stream appeared selected
//   - selecting one stream without "select all" was confusing/impossible
//   - a stream selected without its parent produced a raw JSON invalid_request
//
// This file loads the real legacy form fallback HTML the AS renders and executes its script
// in a real DOM (jsdom), then drives the picker the way a person would and
// asserts the resulting DOM state. It fails on each of the UAT regressions
// above at the level they were actually observed: in-browser behavior.

import assert from "node:assert/strict";
import "./helpers/configured-console-origin.ts";
import { approvalChooseEndDate, approvalCustomEndLine, approvalConfirmFirst, approvalCopies, approvalEnd, approvalEndDateLabel, approvalEndDateLabelUtc, approvalEndOfDay, approvalPickerNeedsSource, approvalTypeCount, HOSTED_SINGLE_USE_TTL_MS, unverifiedAppWarning } from "@pdpp/display";
import { startOfNextZoneDayMs, zoneDayOfMs } from "@pdpp/display/zone";
import { createHash, randomBytes, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { canonicalConnectorKeyFromManifest } from "../server/connector-key.ts";
import { computeHostedMcpDecisionDigest } from "../server/hosted-mcp-decision-digest.ts";
import { GRANT_EXPIRY_ZONE_ERROR, grantExpiryDateBounds } from "../server/hosted-mcp-grant-expiry.ts";
import { startServer } from "../server/index.ts";
import { getDb } from "../server/db.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";

interface JsdomModule {
  JSDOM: new (
    html: string,
    options?: {
      beforeParse?: (window: Record<string, unknown>) => void;
      pretendToBeVisual?: boolean;
      runScripts?: "dangerously";
    }
  ) => { readonly window: unknown };
}

interface PickerClockOverride {
  now: () => number;
  onInterval?: (callback: () => void) => void;
  /** The zone the page's browser reports, read at each call so a test can move it; null reports none. */
  timeZone?: string | null;
}

const { JSDOM } = createRequire(import.meta.url)("jsdom") as JsdomModule;

const __dirname = dirname(fileURLToPath(import.meta.url));
const REFERENCE_IMPL_DIR = join(__dirname, "..");

// `jsdom` ships no bundled types and `@types/jsdom` is not installed (adding a
// dependency is owner-only territory here). These interfaces describe only
// the DOM surface this file actually drives, kept intentionally minimal
// rather than attempting a full ambient `lib.dom` shim.
interface MinimalDomEvent {
  preventDefault: () => void;
}

interface MinimalElement {
  checked: boolean;
  click: () => void;
  closest: (selector: string) => MinimalElement | null;
  readonly dataset: Record<string, string | undefined>;
  readonly disabled: boolean;
  getAttribute: (name: string) => string | null;
  dispatchEvent: (event: MinimalDomEvent) => boolean;
  readonly hidden: boolean;
  readonly indeterminate: boolean;
  open: boolean;
  readonly nextElementSibling: MinimalElement | null;
  querySelector: (selector: string) => MinimalElement | null;
  querySelectorAll: (selector: string) => Iterable<MinimalElement>;
  readonly textContent: string | null;
  compareDocumentPosition: (node: MinimalElement) => number;
  /** Present on inputs; the hidden decision-digest field is read through it. */
  value: string;
}

interface MinimalDocument {
  readonly activeElement: MinimalElement | null;
  getElementById: (id: string) => MinimalElement | null;
  querySelector: (selector: string) => MinimalElement | null;
  querySelectorAll: (selector: string) => Iterable<MinimalElement>;
}

interface MinimalWindow {
  close: () => void;
  document: MinimalDocument;
  FormData: new (form: MinimalElement) => Iterable<[string, string]>;
  Event: {
    new (type: string, opts?: { bubbles?: boolean; cancelable?: boolean }): MinimalDomEvent;
    prototype: { preventDefault: () => void };
  };
}

function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

async function registerFixture(asUrl: string, fixtureName: string): Promise<Record<string, unknown>> {
  const raw = JSON.parse(readFileSync(join(REFERENCE_IMPL_DIR, `fixtures/seed-manifests/${fixtureName}.json`), "utf8"));
  const canonical = canonicalConnectorKeyFromManifest(raw);
  const manifest = canonical && canonical !== raw.connector_id ? { ...raw, connector_id: canonical } : raw;
  const resp = await fetch(`${asUrl}/connectors`, {
    body: JSON.stringify(manifest),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(resp.status, 201, `register ${fixtureName}`);
  return manifest;
}

async function seedActiveFixtureBinding(manifest: Record<string, unknown>, account = "fixture"): Promise<void> {
  const connectorId = mustExist(
    typeof manifest.connector_id === "string" ? manifest.connector_id : null,
    "registered fixture must have a connector id"
  );
  const connectorInstanceId = `cin_picker_${connectorId}_${account}`;
  const now = new Date().toISOString();
  await createSqliteConnectorInstanceStore().upsert({
    connectorId,
    connectorInstanceId,
    createdAt: now,
    displayName: `${connectorId} picker ${account}`,
    ownerSubjectId: "owner_local",
    sourceBinding: { fixture: connectorInstanceId },
    sourceBindingKey: connectorInstanceId,
    sourceKind: "account",
    status: "active",
    updatedAt: now,
  });
}

async function registerClient(asUrl: string, name = "Hosted MCP picker runtime client"): Promise<{ client_id: string }> {
  const resp = await fetch(`${asUrl}/oauth/register`, {
    body: JSON.stringify({
      application_type: "web",
      client_name: name,
      grant_types: ["authorization_code", "refresh_token"],
      redirect_uris: ["https://client.example/callback"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(resp.status, 201);
  return (await resp.json()) as { client_id: string };
}

interface CloseableTestServer {
  readonly asPort: number;
  readonly asServer: { closeAllConnections?: () => void; close: (callback: () => void) => void };
  readonly rsServer: { closeAllConnections?: () => void; close: (callback: () => void) => void };
}

function startOpenTestServer(): Promise<CloseableTestServer> {
  return startServer({ asPort: 0, dbPath: ":memory:", ownerAuthPassword: "", quiet: true, rsPort: 0 });
}

async function closeServer(server: CloseableTestServer): Promise<void> {
  server.asServer.closeAllConnections?.();
  server.rsServer.closeAllConnections?.();
  await Promise.allSettled([
    new Promise<void>((resolve) => server.asServer.close(() => resolve())),
    new Promise<void>((resolve) => server.rsServer.close(() => resolve())),
  ]);
}

function mustExist<T>(value: T | null | undefined, description: string): T {
  assert.ok(value, description);
  return value;
}

// Boot the AS, register three connectors, seed two active owner bindings, and
// verify GET /oauth/authorize hands off to the console, then open the server
// picker for the same challenge. The unheld third catalog entry proves the
// picker filters registered sources through owner holdings.
async function openPickerDom(spotifyAccounts = 1, runPickerScript = true, clientName?: string, clock?: PickerClockOverride) {
  const server = await startOpenTestServer();
  let dom: InstanceType<typeof JSDOM> | undefined;
  try {
    const asUrl = `http://localhost:${server.asPort}`;
    const spotify = await registerFixture(asUrl, "spotify");
    const github = await registerFixture(asUrl, "github");
    await registerFixture(asUrl, "reddit");
    await seedActiveFixtureBinding(spotify);
    for (let index = 1; index < spotifyAccounts; index++) {
      await seedActiveFixtureBinding(spotify, `account ${index}`);
    }
    await seedActiveFixtureBinding(github);
    const client = await registerClient(asUrl, clientName);

    const verifier = randomBytes(32).toString("base64url");
    const authorizeUrl = new URL(`${asUrl}/oauth/authorize`);
    authorizeUrl.searchParams.set("client_id", client.client_id);
    authorizeUrl.searchParams.set("redirect_uri", "https://client.example/callback");
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("state", "runtime-state");
    authorizeUrl.searchParams.set("code_challenge", pkceChallenge(verifier));
    authorizeUrl.searchParams.set("code_challenge_method", "S256");

    const handoff = await fetch(authorizeUrl, { redirect: "manual" });
    assert.equal(handoff.status, 302, "new approvals hand off to the console");
    const location = new URL(mustExist(handoff.headers.get("location"), "handoff must have a location"));
    const challenge = mustExist(location.searchParams.get("challenge"), "handoff must carry a consent challenge");
    const pickerResp = await fetch(`${asUrl}/oauth/authorize/mcp-package?consent_challenge=${encodeURIComponent(challenge)}${runPickerScript ? "" : "&native=1"}`);
    assert.equal(pickerResp.status, 200, "first render must be a fresh picker");
    const html = await pickerResp.text();

    // runScripts: 'dangerously' executes the inline picker <script>, wiring the
    // real event listeners the browser would. pretendToBeVisual provides the
    // requestAnimationFrame API the picker uses to finish its initial sync.
    dom = new JSDOM(html, {
      beforeParse(window) {
        Object.defineProperty(window, "crypto", { configurable: true, value: webcrypto });
        if (clock) {
          Object.defineProperty(window, "Date", {
            configurable: true,
            value: class PickerDate extends Date { static override now() { return clock.now(); } },
          });
          if (clock.onInterval) {
            Object.defineProperty(window, "setInterval", {
              configurable: true,
              value: (callback: () => void) => { clock.onInterval?.(callback); return 1; },
            });
          }
          if (clock.timeZone !== undefined) {
            const browserIntl = (window as { Intl?: typeof Intl }).Intl;
            if (browserIntl) {
              const resolvedOptions = browserIntl.DateTimeFormat.prototype.resolvedOptions;
              Object.defineProperty(browserIntl.DateTimeFormat.prototype, "resolvedOptions", {
                configurable: true,
                value(this: Intl.DateTimeFormat) { return { ...resolvedOptions.call(this), timeZone: clock.timeZone ?? "" }; },
              });
            }
          }
        }
      },
      ...(runPickerScript ? { pretendToBeVisual: true, runScripts: "dangerously" } : {}),
    });
    const window = dom.window as MinimalWindow;
    const { document } = window;
    const form = mustExist(document.querySelector("[data-hosted-mcp-picker-form]"), "picker form must render");

    const sources = () => Array.from(document.querySelectorAll("[data-hosted-mcp-source]"));
    const sourceBoxes = () => Array.from(document.querySelectorAll("[data-hosted-mcp-source-checkbox]"));
    const streamBoxes = () => Array.from(document.querySelectorAll("[data-hosted-mcp-stream-checkbox]"));
    const streamsIn = (source: MinimalElement) =>
      Array.from(source.querySelectorAll("[data-hosted-mcp-stream-checkbox]"));
    const sourceBoxIn = (source: MinimalElement) => source.querySelector("[data-hosted-mcp-source-checkbox]");
    const fire = (el: MinimalElement, type: string) => el.dispatchEvent(new window.Event(type, { bubbles: true }));
    const click = (selector: string) => document.querySelector(selector)?.click();
    // Dispatch a cancelable submit and report whether the picker JS prevented it.
    const submit = () => {
      let prevented = false;
      const evt = new window.Event("submit", { bubbles: true, cancelable: true });
      const original = window.Event.prototype.preventDefault;
      evt.preventDefault = function patched(this: unknown) {
        prevented = true;
        original.call(this);
      };
      form.dispatchEvent(evt);
      return prevented;
    };
    const errorEl = () => form.querySelector("[data-hosted-mcp-picker-error]");
    // The approval binding is hashed with SubtleCrypto, so it lands a
    // microtask after the `change` that triggered it. A real click always
    // arrives long after; these tests drive the DOM synchronously, so they
    // wait for the field the way the page's own submit handler does.
    const decisionDigestField = () => form.querySelector("[data-hosted-mcp-decision-digest]");
    const awaitDecisionDigest = async () => {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        if (decisionDigestField()?.value) {
          return decisionDigestField()?.value;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return decisionDigestField()?.value;
    };

    return {
      awaitDecisionDigest,
      click,
      decisionDigestField,
      async close() {
        window.close();
        await closeServer(server);
      },
      document,
      dom,
      errorEl,
      fire,
      form,
      server,
      sourceBoxes,
      sourceBoxIn,
      sources,
      streamBoxes,
      streamsIn,
      submit,
    };
  } catch (error) {
    (dom?.window as MinimalWindow | undefined)?.close();
    await closeServer(server);
    throw error;
  }
}

/** Ticks the picker's "This is what I want to share." as a person does; with scripts it gates Allow. */
function tickConfirmation(p: { form: MinimalElement; fire: (element: MinimalElement, type: string) => void }) {
  const box = mustExist(p.form.querySelector('input[name="confirm_reviewed_decision"]'), "the confirmation tick");
  box.checked = true;
  p.fire(box, "change");
}

test("picker runtime: all sources render collapsed by default (no auto-expand)", async () => {
  const p = await openPickerDom();
  try {
    assert.equal(p.form.querySelector('button[value="allow"]')?.disabled, true);
    assert.equal(p.form.querySelector('button[value="cancel"]')?.disabled, false);
    assert.equal(p.errorEl()?.hidden, true);
    assert.equal(p.form.querySelector("[data-hosted-mcp-picker-reason]")?.textContent, approvalPickerNeedsSource);
    // With nothing ticked the reason stands directly above the two buttons, and pressing it goes to the first box.
    const reason = mustExist(p.form.querySelector("[data-hosted-mcp-picker-reason]"), "the reason");
    assert.equal(reason.querySelector("a"), null, "the reason leaves no page: it is a button");
    const goToSources = mustExist(reason.querySelector("button"), "the way to the list");
    assert.equal(goToSources.getAttribute("type"), "button", "it never submits the form");
    const firstBox = mustExist(p.form.querySelector("[data-hosted-mcp-source-checkbox]"), "the first box");
    let cameIntoView = 0;
    Object.assign(firstBox, { scrollIntoView: () => { cameIntoView += 1; } });
    goToSources.click();
    assert.equal(cameIntoView, 1);
    assert.equal(firstBox.checked, false, "it ticks nothing for the person");
    assert.equal(reason.nextElementSibling, p.form.querySelector('button[value="allow"]'), "the reason sits directly above Allow");
    assert.ok(p.sources().length >= 2, "fixture should render at least two sources");
    assert.ok(
      p.sources().every((s) => !s.open),
      "no <details> source may start open"
    );
  } finally {
    await p.close();
  }
});

test("only the confirmed native decision can issue, once, with scripts disabled", async () => {
  const p = await openPickerDom(1, false);
  try {
    const asUrl = `http://localhost:${p.server.asPort}`;
    const url = `${asUrl}/oauth/authorize/mcp-package`;
    const { form } = p;
    const window = p.dom.window as MinimalWindow;
    const sentence = mustExist(form.querySelector("[data-hosted-approval-duration]"), "a place for the selected length");
    assert.equal(sentence.hidden && sentence.textContent === "", true, "without script the radio states the length; no server date");
    assert.equal(form.querySelector("[data-hosted-mcp-picker-error]")?.hidden, true);
    const formBody = (dom: MinimalWindow, element: MinimalElement) => new URLSearchParams(Array.from(new dom.FormData(element)));
    const post = (body: URLSearchParams, action = url) => fetch(action, { body, method: "POST", redirect: "manual" });
    const pickerBody = () => {
      const body = formBody(window, form);
      body.set("decision", "allow");
      return body;
    };
    const empty = await post(pickerBody());
    assert.equal(empty.status, 400);
    const emptyDocument = (new JSDOM(await empty.text()).window as MinimalWindow).document;
    const alert = mustExist(emptyDocument.querySelector("[data-hosted-mcp-picker-error]"), "failed submission has an alert");
    assert.equal(alert.hidden, false);
    assert.equal(alert.textContent?.trim(), approvalPickerNeedsSource);
    const source = mustExist(form.querySelector("[data-hosted-mcp-source]"), "a data source is offered");
    mustExist(source.querySelector("[data-hosted-mcp-source-checkbox]"), "source checkbox").checked = true;
    mustExist(source.querySelector("[data-hosted-mcp-stream-checkbox]"), "kind checkbox").checked = true;
    mustExist(form.querySelector('input[name="grant_duration"][value="1y"]'), "one year radio").checked = true;
    const unconfirmed = await post(new URLSearchParams({ consent_challenge: pickerBody().get("consent_challenge") ?? "" }), `${url}/confirm`);
    assert.equal(unconfirmed.status, 400, "a final submit needs a server-reviewed decision");
    const review = await post(pickerBody());
    assert.equal(review.status, 200, "first native submit presents the exact decision");
    const { window: confirmation } = new JSDOM(await review.text()) as { window: MinimalWindow };
    const confirm = mustExist(confirmation.document.querySelector('form[action="/oauth/authorize/mcp-package/confirm"]'), "confirm form");
    const confirmationText = confirmation.document.querySelector("body")?.textContent ?? "";
    assert.equal(getDb().prepare("SELECT count(*) AS count FROM grants").get()?.count, 0);
    const unticked = formBody(confirmation, confirm);
    assert.equal(unticked.has("confirm_reviewed_decision"), false, "the review page's tick starts unticked");
    const refused = await post(unticked, `${url}/confirm`);
    assert.equal(refused.status, 400, "an unticked review approves nothing");
    assert.equal(getDb().prepare("SELECT count(*) AS count FROM grants").get()?.count, 0);
    mustExist(confirmation.document.querySelector('input[name="confirm_reviewed_decision"]'), "the review page's tick").checked = true;
    const confirmed = formBody(confirmation, confirm);
    assert.equal(confirmed.get("confirm_reviewed_decision"), "1", "the tick belongs to the Allow form");
    assert.ok(confirmed.get("confirmation_nonce"));
    assert.equal(confirmed.has("selection"), false);
    assert.equal(confirmed.has("grant_expiry"), false);
    assert.equal(confirmed.has("grant_duration"), false);
    assert.equal(confirmed.has("decision_digest"), false);
    // Choice fields posted at the second step are ignored: the server grants what it saved at the first.
    const approved = await post(new URLSearchParams([...confirmed, ["grant_expiry", "90d"], ["access_mode", "one_time"], ["selection", "unsaved:source"]]), `${url}/confirm`);
    assert.equal(approved.status, 302);
    const grants = getDb().prepare("SELECT expires_at FROM grants").all();
    assert.equal(grants.length, 1, "exactly the saved choices were granted, nothing unsaved");
    const expiresAt = new Date(String(grants[0]?.expires_at));
    const cutoff = new Intl.DateTimeFormat("en-US", {
      day: "numeric", hour: "numeric", minute: "2-digit", month: "short", timeZone: "UTC", year: "numeric",
    }).format(expiresAt);
    assert.ok(confirmationText.replaceAll("\u00a0", " ").includes(`Until ${cutoff} UTC.`), "the review names the exact issued cutoff");
    const seconds = (expiresAt.getTime() - Date.now()) / 1000;
    assert.ok(Math.abs(seconds - 365 * 86_400) < 5, "the issued grant expires in one year");
    assert.equal((await post(confirmed, `${url}/confirm`)).status, 404);
    assert.equal(getDb().prepare("SELECT count(*) AS count FROM grants").get()?.count, 1);
  } finally {
    await p.close();
  }
});

test("with scripts on, each of the four lengths is covered by the page's digest and issues the length it names", async () => {
  const days = (n: number) => n * 86_400;
  const expected = { "24h": 86_400, "90d": days(90), "1y": days(365), never: null } as const;
  const digests = new Set<string>();
  for (const [choice, seconds] of Object.entries(expected)) {
    const p = await openPickerDom();
    try {
      const url = `http://localhost:${p.server.asPort}/oauth/authorize/mcp-package`;
      const window = p.dom.window as MinimalWindow;
      const source = mustExist(p.sources()[0], "source");
      const box = mustExist(p.sourceBoxIn(source), "source checkbox");
      const radio = mustExist(p.form.querySelector(`input[name="grant_duration"][value="${choice}"]`), `${choice} radio`);
      radio.checked = true;
      box.checked = true;
      p.fire(box, "change");
      const digest = mustExist(await p.awaitDecisionDigest(), "the page computes a digest for the choice");
      digests.add(digest);
      // With scripts the picker's Allow approves at once, so it waits for the person's tick, with the reason above it.
      const allowButton = mustExist(p.form.querySelector('button[name="decision"][value="allow"]'), "Allow");
      const tick = mustExist(p.form.querySelector('input[name="confirm_reviewed_decision"]'), "the confirmation tick");
      assert.equal(tick.closest("[data-hosted-mcp-picker-confirm]")?.hidden, false, "the script shows the tick");
      assert.equal(allowButton.disabled, true, "Allow is greyed until the tick");
      assert.equal(p.form.querySelector("[data-hosted-mcp-picker-reason]")?.textContent, approvalConfirmFirst);
      tick.checked = true;
      p.fire(tick, "change");
      await p.awaitDecisionDigest();
      assert.equal(allowButton.disabled, false, "the tick enables Allow");
      const body = new URLSearchParams(Array.from(new window.FormData(p.form)));
      assert.equal(body.get("confirm_reviewed_decision"), "1", "the tick is posted with the decision");
      body.set("decision", "allow");
      assert.deepEqual(body.getAll("grant_duration"), [choice], "one field carries the length");
      assert.equal(body.has("access_mode") || body.has("grant_expiry"), false, "the older two fields are not posted");
      const approved = await fetch(url, { body, method: "POST", redirect: "manual" });
      assert.equal(approved.status, 302, `${choice}: the server recomputes the same digest from the one field`);
      const grants = getDb().prepare("SELECT access_mode, expires_at FROM grants").all();
      assert.equal(grants.length >= 1, true);
      const grant = grants[0] as { access_mode: string; expires_at: string | null };
      assert.equal(grant.access_mode, choice === "24h" ? "single_use" : "continuous");
      if (seconds === null) {
        assert.equal(grant.expires_at, null);
      } else {
        assert.ok(Math.abs((Date.parse(String(grant.expires_at)) - Date.now()) / 1000 - seconds) < 5, `${choice}: expires in ${seconds}s`);
      }
      // A different length than the one the digest was computed for is stale.
      const other = choice === "never" ? "24h" : "never";
      const second = await openPickerDom();
      try {
        const sbox = mustExist(second.sourceBoxIn(mustExist(second.sources()[0], "source")), "source checkbox");
        mustExist(second.form.querySelector(`input[name="grant_duration"][value="${choice}"]`), "radio").checked = true;
        sbox.checked = true;
        mustExist(second.form.querySelector('input[name="confirm_reviewed_decision"]'), "tick").checked = true;
        second.fire(sbox, "change");
        await second.awaitDecisionDigest();
        const stale = new URLSearchParams(Array.from(new (second.dom.window as MinimalWindow).FormData(second.form)));
        stale.set("decision", "allow");
        stale.set("grant_duration", other);
        const refused = await fetch(`http://localhost:${second.server.asPort}/oauth/authorize/mcp-package`, { body: stale, method: "POST", redirect: "manual" });
        assert.equal(refused.status, 400, `${choice}: a length changed after the digest was computed is refused`);
        await refused.text(); // Read the page to its end before the server closes, or the client sees a cut-off response.
        assert.equal(getDb().prepare("SELECT count(*) AS count FROM grants").get()?.count, 0);
      } finally {
        await second.close();
      }
    } finally {
      await p.close();
    }
  }
  assert.equal(digests.size, 4, "each length gives a different digest");
});

// "Pick a date" on the server-drawn page: the day the person picks is what the page hashes, what the review shows and
// what the grant keeps, with or without scripts.
const DAY = 86_400_000;
const utcDay = (days: number) => new Date(Date.now() + days * DAY).toISOString().slice(0, 10);
const grantRows = () => getDb().prepare("SELECT access_mode, expires_at FROM grants").all() as Array<{ access_mode: string; expires_at: string | null }>;

test("with scripts on, Pick a date sends the person's zone: the page says the day, and the grant ends at the end of that day there", async () => {
  // The browser reports Tokyo; the page sends it with the day, and the server resolves the day there.
  const clock: PickerClockOverride = { now: () => Date.now(), timeZone: "Asia/Tokyo" };
  const p = await openPickerDom(1, true, undefined, clock);
  try {
    const url = `http://localhost:${p.server.asPort}/oauth/authorize/mcp-package`;
    const window = p.dom.window as MinimalWindow & { dispatchEvent: (event: MinimalDomEvent) => boolean };
    const tokyoDay = (days: number) => zoneDayOfMs(Date.now() + days * DAY, "Asia/Tokyo");
    const box = mustExist(p.sourceBoxIn(mustExist(p.sources()[0], "source")), "source checkbox");
    box.checked = true;
    p.fire(box, "change");
    const allow = mustExist(p.form.querySelector('button[name="decision"][value="allow"]'), "Allow");
    const note = () => p.form.querySelector("[data-hosted-mcp-picker-reason]")?.textContent;
    const endDate = mustExist(p.form.querySelector('input[name="grant_end_date"]'), "the date field");
    const custom = mustExist(p.form.querySelector('input[name="grant_duration"][value="custom"]'), "Pick a date");
    custom.checked = true;
    p.fire(custom, "change");
    assert.equal(endDate.value, tokyoDay(90), "the day starts 90 days ahead in the person's calendar, as on the app's page");
    assert.equal(endDate.getAttribute("aria-label"), approvalEndDateLabel, "the field no longer says UTC");
    assert.deepEqual([endDate.getAttribute("min"), endDate.getAttribute("max")], Object.values(grantExpiryDateBounds(Date.now(), "Asia/Tokyo")), "the field's bounds are the server's for that zone");
    for (const bad of ["", tokyoDay(-1), tokyoDay(6 * 365)]) {
      endDate.value = bad;
      p.fire(endDate, "change");
      assert.equal(allow.disabled, true, `${JSON.stringify(bad)}: Allow is greyed`);
      assert.equal(note(), approvalChooseEndDate);
    }
    // Today in Tokyo is a day the person may pick.
    endDate.value = tokyoDay(0);
    p.fire(endDate, "change");
    assert.notEqual(note(), approvalChooseEndDate, "today is accepted");
    const date = tokyoDay(45);
    const end = new Date(startOfNextZoneDayMs(date, "Asia/Tokyo") - 1).toISOString();
    assert.notEqual(end, `${date}T23:59:59.999Z`, "Tokyo's end of the day is not UTC's");
    endDate.value = date;
    p.fire(endDate, "change");
    tickConfirmation(p); // The person ticks "This is what I want to share." once the day is picked.
    const confirmBox = mustExist(p.form.querySelector('input[name="confirm_reviewed_decision"]'), "the tick");
    assert.equal(p.form.querySelector("[data-hosted-approval-duration]")?.textContent, approvalCustomEndLine, "the line under the field does not repeat the date the field holds");
    assert.equal(p.form.querySelector("[data-hosted-mcp-end-date-label]")?.textContent, approvalEndDateLabel, "the visible label no longer says UTC");
    assert.ok((p.form.querySelector("[data-hosted-mcp-end-date-display]")?.textContent ?? "").replaceAll("\u00a0", " ").match(/^[A-Z][a-z]{2} \d{1,2}, \d{4}$/u), `with scripts the field shows the day as Mar 12, 2027; got ${JSON.stringify(p.form.querySelector("[data-hosted-mcp-end-date-display]")?.textContent)}`);
    assert.ok((p.form.querySelector("[data-hosted-mcp-picker-summary]")?.textContent ?? "").includes(approvalEndOfDay(date, false).replace(/^Until /u, "until ").replace(/\.$/u, "")), "the summary above Allow still names the day, unbroken");

    // A new zone is a new choice: coming back to the page re-reads it and unticks the confirmation.
    clock.timeZone = "Europe/Paris";
    window.dispatchEvent(new window.Event("focus"));
    assert.equal(confirmBox.checked, false, "a zone change unticks the confirmation");
    assert.equal(allow.disabled, true);
    clock.timeZone = "Asia/Tokyo";
    window.dispatchEvent(new window.Event("focus"));
    assert.equal(confirmBox.checked, false, "it stays unticked until the person ticks again");
    tickConfirmation(p);
    const confirmed = mustExist(await p.awaitDecisionDigest(), "the page hashes the picked day and its zone");
    const endZone = mustExist(p.form.querySelector('input[name="grant_expiry_zone"]'), "the posted zone");
    assert.equal(endZone.value, "Asia/Tokyo");

    // The zone can also change while the page keeps focus, with no event at all. The day is valid in both zones,
    // yet it ends at another moment, so the press is held: the tick is cleared, and the posted zone is the new one.
    clock.timeZone = "America/Los_Angeles";
    assert.equal(p.submit(), true, "a press after an unseen zone change does not post the earlier zone and digest");
    assert.equal(confirmBox.checked, false, "the confirmation is asked for again");
    assert.equal(p.errorEl()?.textContent, approvalConfirmFirst);
    assert.equal(endZone.value, "America/Los_Angeles", "the posted zone follows the zone the page now shows");
    assert.notEqual(await p.awaitDecisionDigest(), confirmed, "the digest covers the new zone");
    clock.timeZone = "Asia/Tokyo";
    window.dispatchEvent(new window.Event("focus"));
    tickConfirmation(p);
    const digest = mustExist(await p.awaitDecisionDigest(), "the page hashes the picked day and its zone");
    assert.equal(digest, confirmed);
    assert.equal(allow.disabled, false);
    assert.equal(p.submit(), false, "with nothing changed since the tick, the press goes through");

    const body = new URLSearchParams(Array.from(new window.FormData(p.form)));
    body.set("decision", "allow");
    assert.deepEqual(
      [body.getAll("grant_duration"), body.getAll("grant_end_date"), body.getAll("grant_expiry_zone"), body.get("decision_digest")],
      [["custom"], [date], ["Asia/Tokyo"], digest]
    );
    for (const [field, value, why] of [
      ["grant_end_date", tokyoDay(46), "another day than the hashed one"],
      ["grant_expiry_zone", "Europe/Paris", "another zone than the hashed one"],
      ["grant_expiry_zone", "", "the same day without its zone"],
    ] as const) {
      const stale = new URLSearchParams(body);
      stale.set(field, value);
      const answer = await fetch(url, { body: stale, method: "POST", redirect: "manual" });
      assert.equal(answer.status, 400, `${why} is refused`);
      await answer.text();
    }
    const unknown = new URLSearchParams(body);
    unknown.set("grant_expiry_zone", "Mars/Olympus_Mons");
    const refused = await fetch(url, { body: unknown, method: "POST", redirect: "manual" });
    assert.equal(refused.status, 400);
    assert.ok((await refused.text()).includes(GRANT_EXPIRY_ZONE_ERROR), "a zone the server does not know is a validation error");
    assert.equal(grantRows().length, 0);
    const approved = await fetch(url, { body, method: "POST", redirect: "manual" });
    assert.equal(approved.status, 302, await approved.clone().text());
    const grants = grantRows();
    assert.equal(grants.length, 1);
    assert.equal(grants[0]?.access_mode, "continuous");
    assert.equal(new Date(String(grants[0]?.expires_at)).toISOString(), end, "the grant keeps exactly the end of the picked day in Tokyo");
  } finally {
    await p.close();
  }
});

test("without scripts, Pick a date carries the picked day into the saved review and the grant, and refuses a missing day", async () => {
  const p = await openPickerDom(1, false);
  try {
    const url = `http://localhost:${p.server.asPort}/oauth/authorize/mcp-package`;
    const window = p.dom.window as MinimalWindow;
    const post = (body: URLSearchParams, action = url) => fetch(action, { body, method: "POST", redirect: "manual" });
    const source = mustExist(p.sources()[0], "source");
    mustExist(p.sourceBoxIn(source), "source checkbox").checked = true;
    mustExist(p.streamsIn(source)[0], "kind checkbox").checked = true;
    mustExist(p.form.querySelector('input[name="grant_duration"][value="custom"]'), "Pick a date").checked = true;
    const endDate = mustExist(p.form.querySelector('input[name="grant_end_date"]'), "the date field");
    const formBody = () => {
      const body = new URLSearchParams(Array.from(new window.FormData(p.form)));
      body.set("decision", "allow");
      return body;
    };
    assert.equal(endDate.value, "", "without scripts the field starts empty");
    const missing = await post(formBody());
    assert.equal(missing.status, 400);
    assert.ok((await missing.text()).includes(approvalChooseEndDate), "the person is told to choose a day");
    assert.equal(grantRows().length, 0);

    assert.equal(endDate.getAttribute("aria-label"), approvalEndDateLabelUtc, "without scripts the field says the day ends in UTC");
    // Today and yesterday on the UTC calendar: yesterday is refused, today is reviewed.
    endDate.value = utcDay(-1);
    const yesterday = await post(formBody());
    assert.equal(yesterday.status, 400, "yesterday (UTC) is refused");
    await yesterday.text();
    endDate.value = utcDay(0);
    const today = await post(formBody());
    assert.equal(today.status, 200, "today (UTC) is accepted and reviewed");
    await today.text();
    assert.equal(grantRows().length, 0);

    const date = utcDay(30);
    const end = `${date}T23:59:59.999Z`;
    endDate.value = date;
    const review = await post(formBody());
    assert.equal(review.status, 200, "the first native submit shows the exact decision");
    const { window: confirmation } = new JSDOM(await review.text()) as { window: MinimalWindow };
    assert.ok((confirmation.document.querySelector("body")?.textContent ?? "").includes(approvalEndOfDay(date, true)), "the review names the picked day, in UTC time");
    const confirm = mustExist(confirmation.document.querySelector('form[action="/oauth/authorize/mcp-package/confirm"]'), "confirm form");
    mustExist(confirmation.document.querySelector('input[name="confirm_reviewed_decision"]'), "the review page's tick").checked = true;
    const confirmed = new URLSearchParams(Array.from(new confirmation.FormData(confirm)));
    assert.equal(confirmed.has("grant_end_date"), false, "the second step carries only the saved record's reference");
    const approved = await post(new URLSearchParams([...confirmed, ["grant_duration", "custom"], ["grant_end_date", utcDay(300)]]), `${url}/confirm`);
    assert.equal(approved.status, 400, "a length sent to the second step is refused; the saved day cannot be swapped");
    const issued = await post(confirmed, `${url}/confirm`);
    assert.equal(issued.status, 302);
    const grants = grantRows();
    assert.equal(grants.length, 1);
    assert.equal(Date.parse(String(grants[0]?.expires_at)), Date.parse(end), "the grant keeps the day the review showed");
  } finally {
    await p.close();
  }
});

test("with a picked day, Clear greys Allow and Don't allow issues nothing", async () => {
  const p = await openPickerDom();
  try {
    const url = `http://localhost:${p.server.asPort}/oauth/authorize/mcp-package`;
    const window = p.dom.window as MinimalWindow;
    const box = mustExist(p.sourceBoxIn(mustExist(p.sources()[0], "source")), "source checkbox");
    box.checked = true;
    p.fire(box, "change");
    const custom = mustExist(p.form.querySelector('input[name="grant_duration"][value="custom"]'), "Pick a date");
    custom.checked = true;
    p.fire(custom, "change");
    tickConfirmation(p);
    await p.awaitDecisionDigest();
    const allow = mustExist(p.form.querySelector('button[name="decision"][value="allow"]'), "Allow");
    assert.equal(allow.disabled, false);
    p.click("[data-hosted-mcp-clear-sources]");
    assert.equal(allow.disabled, true, "Clear leaves nothing to allow");
    assert.equal(p.form.querySelector("[data-hosted-mcp-picker-reason]")?.textContent, approvalPickerNeedsSource);
    assert.equal(p.decisionDigestField()?.value, "", "no digest is left for the cleared choice");
    box.checked = true;
    p.fire(box, "change");
    await p.awaitDecisionDigest();
    const body = new URLSearchParams(Array.from(new window.FormData(p.form)));
    body.set("decision", "cancel");
    const refused = await fetch(`${url}/cancel`, { body, method: "POST", redirect: "manual" });
    assert.equal(refused.status, 302);
    assert.equal(new URL(mustExist(refused.headers.get("location"), "refusal redirect")).searchParams.get("error"), "access_denied");
    assert.equal(grantRows().length, 0, "Don't allow with a picked day issues nothing");
  } finally {
    await p.close();
  }
});

test("fixed choices show a local prospective cutoff and refresh while the owner waits", async () => {
  let now = Date.parse("2026-12-03T12:34:00.000Z");
  let refreshClock: (() => void) | undefined;
  const p = await openPickerDom(1, true, undefined, { now: () => now, onInterval: (callback) => { refreshClock = callback; } });
  try {
    const source = mustExist(p.sources()[0], "source");
    const sourceBox = mustExist(p.sourceBoxIn(source), "source checkbox");
    sourceBox.checked = true;
    p.fire(sourceBox, "change");
    const summary = mustExist(p.form.querySelector("[data-hosted-mcp-picker-summary]"), "selection summary");
    const sentence = mustExist(p.form.querySelector("[data-hosted-approval-duration]"), "duration sentence");
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    for (const [choice, durationMs, fallback] of [
      ["24h", HOSTED_SINGLE_USE_TTL_MS, "For 24 hours."],
      ["90d", 90 * 86_400_000, "For 90 days."],
      ["1y", 365 * 86_400_000, "For 1 year."],
      ["never", 0, "Until you remove it."],
    ] as const) {
      const radio = mustExist(p.form.querySelector('input[name="grant_duration"][value="' + choice + '"]'), choice + " radio");
      radio.checked = true;
      p.fire(radio, "change");
      tickConfirmation(p); // A new length unticks the box; the person ticks it again. This test is about the length.
      const expectedSentence = durationMs
        ? `If you allow now, access ends ${approvalEnd(now + durationMs, { now, timeZone }).slice("until ".length)}.`
        : fallback;
      assert.equal(sentence.textContent, expectedSentence, choice + " duration sentence");
      assert.ok(summary.textContent?.endsWith(expectedSentence.slice(0, -1).replace(/^./u, letter => letter.toLowerCase())), choice + " summary matches the duration sentence");
    }
    const radio = mustExist(p.form.querySelector('input[name="grant_duration"][value="24h"]'), "24-hour radio");
    radio.checked = true;
    p.fire(radio, "change");
    const before = sentence.textContent;
    now += 60_000;
    refreshClock?.();
    assert.notEqual(sentence.textContent, before, "the prospective deadline moves forward while the page stays open");
  } finally {
    await p.close();
  }
});

test("the hosted picker falls back to the chosen length when the browser has no time zone", async () => {
  const p = await openPickerDom(1, true, undefined, { now: () => Date.parse("2026-12-03T12:34:00.000Z"), timeZone: null });
  try {
    const source = mustExist(p.sources()[0], "source");
    const sourceBox = mustExist(p.sourceBoxIn(source), "source checkbox");
    sourceBox.checked = true;
    p.fire(sourceBox, "change");
    const radio = mustExist(p.form.querySelector('input[name="grant_duration"][value="90d"]'), "90-day radio");
    radio.checked = true;
    p.fire(radio, "change");
    tickConfirmation(p); // The person ticks "This is what I want to share."; this test is about the length.
    assert.equal(p.form.querySelector("[data-hosted-approval-duration]")?.textContent, "For 90 days.");
    assert.ok(p.form.querySelector("[data-hosted-mcp-picker-summary]")?.textContent?.endsWith("for 90 days"));
  } finally {
    await p.close();
  }
});

test("a challenge on the two-step path cannot be approved with a digest the client computed itself", async () => {
  const p = await openPickerDom(1, true);
  try {
    const url = `http://localhost:${p.server.asPort}/oauth/authorize/mcp-package`;
    const window = p.dom.window as MinimalWindow;
    const source = mustExist(p.sources()[0], "source");
    const box = mustExist(p.sourceBoxIn(source), "source checkbox");
    box.checked = true;
    mustExist(p.form.querySelector('input[name="confirm_reviewed_decision"]'), "tick").checked = true;
    p.fire(box, "change");
    await p.awaitDecisionDigest();
    const body = new URLSearchParams(Array.from(new window.FormData(p.form)));
    body.set("decision", "allow");
    assert.ok(body.get("decision_digest"), "the scripted picker computes its own digest");
    const challenge = mustExist(body.get("consent_challenge"), "challenge");
    // The same pending approval is now taken on the no-script, two-step path.
    const marked = await fetch(`${url}?consent_challenge=${encodeURIComponent(challenge)}&native=1`);
    assert.equal(marked.status, 200);
    await marked.text();
    const direct = await fetch(url, { body, method: "POST", redirect: "manual" });
    assert.equal(direct.status, 404, "no saved confirmed record: the direct post is refused");
    await direct.text();
    assert.equal(getDb().prepare("SELECT count(*) AS count FROM grants").get()?.count, 0);
  } finally {
    await p.close();
  }
});

test("a confirmation needs the saved record's one-time reference", async () => {
  const p = await openPickerDom(1, false);
  try {
    const url = `http://localhost:${p.server.asPort}/oauth/authorize/mcp-package`;
    const window = p.dom.window as MinimalWindow;
    const source = mustExist(p.sources()[0], "source");
    mustExist(p.sourceBoxIn(source), "source checkbox").checked = true;
    mustExist(p.streamsIn(source)[0], "kind checkbox").checked = true;
    const body = new URLSearchParams(Array.from(new window.FormData(p.form)));
    body.set("decision", "allow");
    const challenge = mustExist(body.get("consent_challenge"), "challenge");
    const post = (fields: URLSearchParams) => fetch(`${url}/confirm`, { body: fields, method: "POST", redirect: "manual" });
    const withReference = (nonce: string) => new URLSearchParams({ confirmation_nonce: nonce, consent_challenge: challenge });
    // No first step yet: the marker alone never releases anything.
    assert.equal((await post(withReference("required"))).status, 400);
    const review = await fetch(url, { body, method: "POST", redirect: "manual" });
    assert.equal(review.status, 200);
    await review.text();
    assert.equal((await post(withReference("guessed"))).status, 400);
    assert.equal(getDb().prepare("SELECT count(*) AS count FROM grants").get()?.count, 0);
  } finally {
    await p.close();
  }
});

test("the no-script pages limit a long app name to 60 characters", async () => {
  const longName = `Name${"x".repeat(100)}`;
  const p = await openPickerDom(1, false, longName);
  try {
    const url = `http://localhost:${p.server.asPort}/oauth/authorize/mcp-package`;
    const window = p.dom.window as MinimalWindow;
    const source = mustExist(p.sources()[0], "source");
    mustExist(p.sourceBoxIn(source), "source checkbox").checked = true;
    mustExist(p.streamsIn(source)[0], "kind checkbox").checked = true;
    const body = new URLSearchParams(Array.from(new window.FormData(p.form)));
    body.set("decision", "allow");
    const picker = window.document.querySelector("body")?.textContent ?? "";
    const review = await fetch(url, { body, method: "POST", redirect: "manual" });
    assert.equal(review.status, 200);
    const reviewText = (new JSDOM(await review.text()).window as MinimalWindow).document.querySelector("body")?.textContent ?? "";
    for (const text of [picker, reviewText]) {
      assert.ok(text.includes("Name"), "the page names the app");
      assert.ok(!text.includes(longName), "the full long name is not shown");
      assert.ok(!text.includes("x".repeat(61)), "no run of the name exceeds the limit");
    }
  } finally {
    await p.close();
  }
});

for (const reviewFirst of [false, true]) {
  test(`native refusal ${reviewFirst ? "after review" : "in the picker"} issues nothing`, async () => {
    const p = await openPickerDom(1, false);
    try {
      const url = `http://localhost:${p.server.asPort}/oauth/authorize/mcp-package`;
      const window = p.dom.window as MinimalWindow;
      const post = (body: URLSearchParams, action: string) => fetch(`${url}${action}`, { body, method: "POST", redirect: "manual" });
      let decision = new URLSearchParams(Array.from(new window.FormData(p.form)));
      if (reviewFirst) {
        const source = mustExist(p.sources()[0], "source");
        mustExist(p.sourceBoxIn(source), "source checkbox").checked = true;
        mustExist(p.streamsIn(source)[0], "kind checkbox").checked = true;
        decision = new URLSearchParams(Array.from(new window.FormData(p.form)));
        decision.set("decision", "allow");
        const review = await post(decision, "");
        assert.equal(review.status, 200);
        const { window: confirmation } = new JSDOM(await review.text()) as { window: MinimalWindow };
        const deny = mustExist(confirmation.document.querySelector('form[action$="/cancel"]'), "confirmation offers refusal");
        decision = new URLSearchParams(Array.from(new confirmation.FormData(deny)));
      }
      const refused = await post(decision, "/cancel");
      assert.equal(refused.status, 302);
      assert.equal(new URL(mustExist(refused.headers.get("location"), "refusal redirect")).searchParams.get("error"), "access_denied");
      assert.equal(getDb().prepare("SELECT count(*) AS count FROM grants").get()?.count, 0);
      assert.equal((await post(decision, "/confirm")).status, 404);
    } finally {
      await p.close();
    }
  });
}

test("picker runtime: a registered source without an active owner binding does not render", async () => {
  const p = await openPickerDom();
  try {
    assert.equal(p.sources().length, 2, "only the two active owner bindings may render as picker sources");
  } finally {
    await p.close();
  }
});

test("picker runtime: nothing is selected on load (no phantom all-streams-selected)", async () => {
  const p = await openPickerDom();
  try {
    assert.ok(p.sourceBoxes().length >= 2 && p.streamBoxes().length >= 2, "render must contain pickable boxes");
    // After the IIFE's on-load syncSource pass, the human must see zero selection.
    assert.ok(
      p.sourceBoxes().every((b) => !b.checked),
      "no source checkbox may start checked"
    );
    assert.ok(
      p.sourceBoxes().every((b) => !b.indeterminate),
      "no source checkbox may start indeterminate"
    );
    assert.ok(
      p.streamBoxes().every((b) => !b.checked),
      "no stream checkbox may start checked"
    );
    assert.ok(
      p.sources().every((s) => s.dataset.sourceSelected === "false"),
      'every source must report data-source-selected="false"'
    );
  } finally {
    await p.close();
  }
});

test("picker runtime: a single stream can be selected without selecting the whole source", async () => {
  const p = await openPickerDom();
  try {
    const source = mustExist(p.sources()[0], "at least one source must render");
    const streams = p.streamsIn(source);
    assert.ok(streams.length >= 2, "need a multi-stream source for this assertion");

    // Check exactly one stream and fire its change event (a real user click).
    const firstStream = mustExist(streams[0], "at least one stream must render");
    firstStream.checked = true;
    p.fire(firstStream, "change");
    tickConfirmation(p); // The person ticks "This is what I want to share."; this test is about the choices.

    const checkedInSource = p.streamsIn(source).filter((s) => s.checked).length;
    assert.equal(checkedInSource, 1, "selecting one stream must NOT cascade to its siblings");

    const sourceBox = mustExist(p.sourceBoxIn(source), "the source checkbox must render");
    assert.equal(sourceBox.checked, true, "one selected stream marks its parent source selected");
    assert.equal(
      sourceBox.indeterminate,
      true,
      "a partial stream selection leaves the parent indeterminate, not fully checked"
    );
    assert.equal(source.dataset.sourceSelected, "true", "the source must report selected once a stream is checked");
    // The row's count follows the ticks, in the words the console's row uses.
    const rowCount = () => source.querySelector("[data-hosted-mcp-type-count]")?.textContent;
    assert.equal(rowCount(), approvalTypeCount(1, streams.length), "one ticked of those offered");
    // The same selection that lets Allow be pressed replaces its reason.
    assert.equal(p.form.querySelector('button[value="allow"]')?.disabled, false, "one type of data ticked: Allow can be pressed");
    assert.notEqual(p.form.querySelector("[data-hosted-mcp-picker-reason]")?.textContent, approvalPickerNeedsSource);
    firstStream.checked = false;
    p.fire(firstStream, "change");
    assert.equal(rowCount(), approvalTypeCount(0, streams.length), "nothing ticked again: the count goes back to none");
    assert.equal(p.form.querySelector('button[value="allow"]')?.disabled, true, "nothing ticked again: Allow is greyed again");
    assert.equal(p.form.querySelector("[data-hosted-mcp-picker-reason]")?.textContent, approvalPickerNeedsSource);
  } finally {
    await p.close();
  }
});

test("picker runtime: toggling the source checkbox selects every stream (whole-source)", async () => {
  const p = await openPickerDom();
  try {
    const source = mustExist(p.sources()[0], "at least one source must render");
    const sourceBox = mustExist(p.sourceBoxIn(source), "the source checkbox must render");
    sourceBox.checked = true;
    p.fire(sourceBox, "change");

    const streams = p.streamsIn(source);
    assert.ok(streams.length > 0);
    assert.ok(
      streams.every((s) => s.checked),
      "checking the source must check all of its streams"
    );
    assert.equal(sourceBox.indeterminate, false, "a fully-selected source is not indeterminate");
  } finally {
    await p.close();
  }
});

test("picker runtime: an empty submit is blocked in-browser with an inline error (never a raw JSON path)", async () => {
  const p = await openPickerDom();
  try {
    const prevented = p.submit();
    assert.equal(prevented, true, "submitting with nothing selected must be prevented client-side");
    const err = mustExist(p.errorEl(), "an inline validation error must render");
    assert.ok(!err.hidden, "an inline validation error must be shown");
    assert.ok(
      mustExist(err.textContent, "error element must carry text").trim().length > 0,
      "the inline error must carry guidance text"
    );
  } finally {
    await p.close();
  }
});

test("picker runtime: a valid single-stream selection submits (not prevented)", async () => {
  const p = await openPickerDom();
  try {
    const stream = mustExist(
      mustExist(p.sources()[0], "at least one source must render").querySelector("[data-hosted-mcp-stream-checkbox]"),
      "the source must render a stream checkbox"
    );
    stream.checked = true;
    p.fire(stream, "change");
    tickConfirmation(p); // The person ticks "This is what I want to share."; this test is about the choices.
    await p.awaitDecisionDigest();

    // jsdom exposes no SubtleCrypto, which is the same situation as a browser
    // on a non-secure origin — a real case, since a local instance is reached
    // over plain HTTP. The picker must degrade rather than trap the owner:
    // the digest stays empty, nothing throws, and the submit is allowed
    // through on the retry so the SERVER's fail-closed check is what rejects
    // it (with a page telling the owner to review again), instead of a button
    // that silently does nothing forever.
    const digest = p.decisionDigestField()?.value ?? "";
    if (digest) {
      assert.match(digest, /^sha256:/, "a computed binding must be a sha256 digest");
    }
    p.submit();
    const prevented = p.submit();
    assert.equal(prevented, false, "a valid one-stream selection must never be trapped by the binding guard");
  } finally {
    await p.close();
  }
});

test("picker runtime: decision digest matches the AS payload for expiry, selected fields, and date range", async () => {
  const p = await openPickerDom();
  try {
    const stream = mustExist(
      p.streamBoxes().find((candidate) => candidate.dataset.streamName === "saved_tracks"),
      "the fixture must render the saved_tracks stream"
    );
    const sourceKey = mustExist(stream.dataset.sourceKey, "stream checkbox must carry its source key");
    const scope = mustExist(
      stream.closest(".hosted-ui-stream-option")?.nextElementSibling,
      "the stream must carry scope controls beside its checkbox"
    );
    const fieldInputs = Array.from(scope.querySelectorAll('input[name^="narrow_fields_"]'));
    assert.ok(fieldInputs.length > 1, "the fixture must expose optional field checkboxes");
    for (const input of fieldInputs) {
      input.checked = input.value === "artist_names";
    }
    const since = mustExist(scope.querySelector('input[name^="narrow_since_"]'), "the fixture must expose a start date");
    const until = mustExist(scope.querySelector('input[name^="narrow_until_"]'), "the fixture must expose an end date");
    since.value = "2025-01-01";
    until.value = "2025-01-31";
    const expiry = mustExist(
      p.form.querySelector('input[name="grant_duration"][value="1y"]'),
      "the picker must offer the one-year grant expiry"
    );
    expiry.checked = true;
    stream.checked = true;

    p.fire(stream, "change");
    p.fire(scope, "change");
    p.fire(expiry, "change");
    const actual = await p.awaitDecisionDigest();
    const clientId = mustExist(p.form.querySelector('input[name="client_id"]')?.value, "form must carry client_id");
    const expected = computeHostedMcpDecisionDigest({
      accessMode: "continuous",
      clientId,
      grantExpiry: "1y",
      sources: [
        {
          sourceKey,
          streams: [
            {
              fields: ["artist_names", "id", "name"],
              name: "saved_tracks",
              timeRange: { since: "2025-01-01", until: "2025-01-31" },
            },
          ],
        },
      ],
    });

    assert.equal(actual, expected, "browser digest must match the AS recomputation payload");
    const label = mustExist(scope.querySelector("summary"), "scope beside the type's checkbox");
    assert.match(label.textContent ?? "", /3 of \d+ fields/);
    assert.match(label.textContent ?? "", /From Jan 1, 2025.*Through Jan 31, 2025/);
  } finally {
    await p.close();
  }
});

/** The saved_tracks stream of the first source, with the scope controls beside it. */
function savedTracks(p: Awaited<ReturnType<typeof openPickerDom>>) {
  const stream = mustExist(
    p.streamBoxes().find((candidate) => candidate.dataset.streamName === "saved_tracks"),
    "the fixture must render the saved_tracks stream"
  );
  const scope = mustExist(stream.closest(".hosted-ui-stream-option")?.nextElementSibling, "the stream's scope controls");
  return {
    scope,
    since: mustExist(scope.querySelector('input[name^="narrow_since_"]'), "a start date"),
    stream,
    until: mustExist(scope.querySelector('input[name^="narrow_until_"]'), "an end date"),
  };
}

test("picker runtime: a start date after the end date greys Allow with its reason and holds the submit", async () => {
  const p = await openPickerDom();
  try {
    const { scope, since, stream, until } = savedTracks(p);
    stream.checked = true;
    p.fire(stream, "change");
    since.value = "2025-02-01";
    until.value = "2025-01-01";
    p.fire(scope, "change");
    const allow = mustExist(p.form.querySelector('button[name="decision"][value="allow"]'), "Allow");
    const summary = mustExist(p.form.querySelector("[data-hosted-mcp-picker-reason]"), "the line above the buttons");
    assert.equal(allow.disabled, true, "Allow is greyed while the server would refuse these dates");
    assert.equal(summary.textContent, "Check the dates you limited.", "the line above the buttons says why");
    assert.equal(p.submit(), true, "the submit is held");
    assert.equal(mustExist(p.errorEl(), "the error").textContent?.trim(), "Check the dates you limited.");

    until.value = "2025-02-28";
    p.fire(scope, "change");
    tickConfirmation(p);
    assert.equal(allow.disabled, false, "Allow comes back once the range is real");
    assert.notEqual(summary.textContent, "Check the dates you limited.");
  } finally {
    await p.close();
  }
});

test("picker runtime: a change after the tick unticks it, so the tick never confirms choices the person has not seen", async () => {
  const p = await openPickerDom();
  try {
    const { scope, since, stream } = savedTracks(p);
    const allow = mustExist(p.form.querySelector('button[name="decision"][value="allow"]'), "Allow");
    const box = mustExist(p.form.querySelector('input[name="confirm_reviewed_decision"]'), "the confirmation tick");
    const note = () => p.form.querySelector("[data-hosted-mcp-picker-reason]")?.textContent;
    stream.checked = true;
    p.fire(stream, "change");
    const changes: [string, () => void][] = [
      ["a type", () => { const other = mustExist(p.streamBoxes().find((candidate) => candidate !== stream), "another type"); other.checked = true; p.fire(other, "change"); }],
      ["a date", () => { since.value = "2025-01-01"; p.fire(scope, "change"); }],
      ["a field", () => { const field = mustExist(scope.querySelector('input[name^="narrow_fields_"][value="artist_names"]'), "an optional field"); field.checked = false; p.fire(field, "change"); }],
      ["the length", () => { const radio = mustExist(p.form.querySelector('input[name="grant_duration"][value="1y"]'), "1 year"); radio.checked = true; p.fire(radio, "change"); }],
    ];
    for (const [what, change] of changes) {
      tickConfirmation(p);
      assert.equal(allow.disabled, false, `${what}: control, the tick enables Allow`);
      change();
      assert.equal(box.checked, false, `${what}: changing the choice unticks the box`);
      assert.equal(allow.disabled, true, `${what}: Allow is greyed again`);
      assert.equal(note(), approvalConfirmFirst, `${what}: the line above the buttons asks for the tick again`);
    }
    tickConfirmation(p);
    p.fire(scope, "change");
    assert.equal(box.checked, true, "an event that changes nothing leaves the tick alone");
  } finally {
    await p.close();
  }
});

test("picker runtime: a choice changed while its digest is computed never sends the earlier choice's digest", async () => {
  const p = await openPickerDom();
  try {
    const { scope, stream } = savedTracks(p);
    stream.checked = true;
    p.fire(stream, "change");
    const first = mustExist(await p.awaitDecisionDigest(), "the first choice's digest");

    const field = mustExist(scope.querySelector('input[name^="narrow_fields_"][value="artist_names"]'), "an optional field");
    field.checked = false;
    p.fire(field, "change");
    assert.equal(p.decisionDigestField()?.value, "", "the earlier digest is gone the moment the choice changes");
    const second = mustExist(await p.awaitDecisionDigest(), "the changed choice's digest");
    assert.notEqual(second, first);

    // Two quick changes: only the last choice's digest may land.
    field.checked = true;
    p.fire(field, "change");
    stream.checked = true;
    p.fire(stream, "change");
    assert.equal(await p.awaitDecisionDigest(), first, "the digest follows the latest choice");
  } finally {
    await p.close();
  }
});

test("picker runtime: bulk selection selects and clears without a separate disclosure toolbar", async () => {
  const p = await openPickerDom();
  try {
    const sources = p.sources();
    sources[0]!.open = true;
    const toolbar = p.document.querySelector(".hosted-ui-picker-toolbar");
    assert.deepEqual(Array.from(toolbar?.querySelectorAll("button") ?? [], button => button.textContent), ["Select all", "Clear"]);
    // Select all → every stream checked, every source selected.
    p.click("[data-hosted-mcp-select-sources]");
    assert.ok(
      p
        .streamBoxes()
        .filter((b) => !b.disabled)
        .every((b) => b.checked),
      "Select all must check every enabled stream"
    );

    const disclosureState = sources.map(source => source.open);
    // Clear must leave the source disclosures in their current state.
    p.click("[data-hosted-mcp-clear-sources]");
    assert.ok(
      p.streamBoxes().every((b) => !b.checked),
      "Clear all must uncheck every stream"
    );
    assert.ok(
      p.sourceBoxes().every((b) => !b.checked),
      "Clear all must uncheck every source"
    );

    assert.deepEqual(sources.map(source => source.open), disclosureState);
  } finally {
    await p.close();
  }
});

test("picker runtime: the parent checkbox selects and clears its own source, with no per-source buttons", async () => {
  // The 54 per-source `Select every stream` / `Clear this source` buttons are
  // gone. They existed because 27 sources made bulk affordances feel
  // necessary, but the tri-state parent checkbox already does exactly this
  // job — and a control that needs two buttons to explain it is a control
  // that is not working. This proves the parent alone covers both directions.
  const p = await openPickerDom();
  try {
    const source = mustExist(p.sources()[0], "at least one source must render");
    assert.equal(
      source.querySelector("[data-hosted-mcp-clear-streams]"),
      null,
      "no per-source clear button remains"
    );
    assert.equal(
      source.querySelector("[data-hosted-mcp-select-streams]"),
      null,
      "no per-source select-every button remains"
    );

    const sourceBox = mustExist(p.sourceBoxIn(source), "the source checkbox must render");
    sourceBox.checked = true;
    p.fire(sourceBox, "change");
    assert.ok(
      p.streamsIn(source).every((s) => s.checked),
      "checking the parent selects every stream in that source"
    );
    assert.equal(source.open, true, "selecting a source opens it");
    assert.equal(source.dataset.sourceSelected, "true", "the source reads as selected");

    sourceBox.checked = false;
    p.fire(sourceBox, "change");
    assert.ok(
      p.streamsIn(source).every((s) => !s.checked),
      "unchecking the parent clears every stream in that source"
    );
    assert.equal(source.dataset.sourceSelected, "false", "the source reads as deselected");
  } finally {
    await p.close();
  }
});

test("picker runtime: Enter in a field never answers the request", async () => {
  // Allow is the form's first submit button, so a browser's implicit submit
  // on Enter would approve. Only a click on Allow or Don't allow may decide.
  const p = await openPickerDom();
  try {
    const KeyboardEvent = (p.dom.window as unknown as {
      KeyboardEvent: new (type: string, init: { key: string; bubbles: boolean; cancelable: boolean }) => MinimalDomEvent;
    }).KeyboardEvent;
    const dateInput = mustExist(p.form.querySelector('input[type="date"]'), "a date field must render");
    const sourceBox = mustExist(p.sourceBoxes()[0], "a source checkbox must render");
    for (const field of [dateInput, sourceBox]) {
      const notPrevented = field.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }));
      assert.equal(notPrevented, false, "Enter in a field is held back from the form's default button");
    }
  } finally {
    await p.close();
  }
});


test("server picker keeps the checked choices when their accounts are closed and filtered", async () => {
  const p = await openPickerDom(8);
  try {
    const accounts = p.sources().filter(source => source.dataset.service === "spotify").slice(0, 2);
    assert.equal(accounts.length, 2);
    const choices = accounts.map(source => {
      const stream = mustExist(p.streamsIn(source)[0], "a selectable type");
      stream.checked = true;
      p.fire(stream, "change");
      source.open = false;
      return stream;
    });
    const search = mustExist(p.form.querySelector("[data-hosted-mcp-filter]"), "filter field");
    search.value = "GitHub";
    p.fire(search, "input");
    assert.ok(accounts.every(source => source.hidden && !source.open));

    const select = (name: string, value: string) => {
      const control = mustExist(p.form.querySelector(`input[name="${name}"][value="${value}"]`), value);
      control.checked = true;
      p.fire(control, "change");
    };
    const summary = mustExist(p.form.querySelector("[data-hosted-mcp-picker-summary]"), "the choice summary");
    const hiddenLine = mustExist(p.form.querySelector("[data-approval-hidden-ticked]"), "the ticked-not-shown line above the list");
    assert.equal(hiddenLine.hidden, false);
    assert.match(hiddenLine.textContent ?? "", /2 ticked, not shown\.Show all/);
    assert.doesNotMatch(summary.textContent ?? "", /ticked, not shown/, "the foot line no longer carries it");
    const sourceList = mustExist(p.form.querySelector(".hosted-ui-option-group"), "the source list");
    assert.ok(hiddenLine.compareDocumentPosition(sourceList) & 4, "the ticked-not-shown line sits before the source list");
    const searchClear = mustExist(p.form.querySelector("[data-hosted-mcp-filter-clear]"), "the search clear mark");
    assert.equal(searchClear.hidden, false, "the clear mark shows while a search is typed");
    assert.equal(searchClear.textContent, "×");
    assert.equal(searchClear.getAttribute("aria-label"), "Clear search");
    const shownSource = mustExist(p.sources().find(source => !source.hidden), "a source matching GitHub");
    const shownStream = mustExist(p.streamsIn(shownSource)[0], "a selectable type in the matching source");
    shownStream.checked = true;
    p.fire(shownStream, "change");
    assert.match(hiddenLine.textContent ?? "", /2 more ticked, not shown\./);
    shownStream.checked = false;
    p.fire(shownStream, "change");
    assert.match(hiddenLine.textContent ?? "", /2 ticked, not shown\./);
    const allow = mustExist(p.form.querySelector('button[value="allow"]'), "Allow");
    const reason = mustExist(p.form.querySelector("[data-hosted-mcp-picker-reason]"), "the reason above Allow");
    assert.equal(reason.hidden, false);
    assert.equal(reason.textContent, approvalConfirmFirst);
    assert.equal(allow.disabled, true, "Allow stays disabled with two accounts selected and the confirmation unticked");
    tickConfirmation(p);
    assert.equal(allow.disabled, false, "confirming the two-account choice enables Allow");
    assert.equal(reason.hidden, true);
    const before = (selector: string) => {
      const element = mustExist(p.document.querySelector(selector), selector);
      assert.ok(element.compareDocumentPosition(allow) & 4, `${selector} comes before Allow`);
      assert.equal(element.closest("[hidden], details:not([open])"), null);
      return element.textContent ?? "";
    };
    assert.match(before("[data-approval-hidden-ticked]"), /2 ticked, not shown\./);
    await p.awaitDecisionDigest();
    assert.equal(p.submit(), false, "Allow submits the reviewed choices");
    const window = p.dom.window as unknown as MinimalWindow;
    const sent = new URLSearchParams(Array.from(new window.FormData(p.form)));
    assert.deepEqual(sent.getAll("stream"), choices.map(choice => choice.value), "only the two disclosed choices are sent");

    // "Show all" and the search clear mark both clear the search, as in the app.
    p.click("[data-hosted-mcp-show-all]");
    assert.equal(search.value, "", "Show all clears the search");
    assert.equal(hiddenLine.hidden, true);
    assert.ok(accounts.every(source => !source.hidden), "Show all shows every source again");
    assert.equal(searchClear.hidden, true, "the clear mark hides with no search");
    search.value = "GitHub";
    p.fire(search, "input");
    assert.equal(searchClear.hidden, false);
    p.click("[data-hosted-mcp-filter-clear]");
    assert.equal(search.value, "", "the clear mark clears the search");
    assert.ok(accounts.every(source => !source.hidden));
    search.value = "GitHub";
    p.fire(search, "input");
    assert.match(hiddenLine.textContent ?? "", /2 ticked, not shown\./);
    // "Clear shown" clears only what the search shows: the ticked accounts it
    // hides stay ticked and are still named above the list.
    const clear = mustExist(p.form.querySelector("[data-hosted-mcp-clear-sources]"), "Clear");
    assert.equal(clear.textContent, "Clear shown");
    p.click("[data-hosted-mcp-clear-sources]");
    assert.ok(choices.every(choice => choice.checked), "Clear shown keeps the ticked accounts the search hides");
    assert.match(hiddenLine.textContent ?? "", /2 ticked, not shown\./);
    search.value = "";
    p.fire(search, "input");
    assert.equal(clear.textContent, "Clear");
    p.click("[data-hosted-mcp-clear-sources]");
    assert.ok(choices.every(choice => !choice.checked), "with no search, Clear clears every account");
    assert.doesNotMatch(p.form.textContent ?? "", /ticked, not shown/);
    search.value = "GitHub";
    p.fire(search, "input");
    for (const choice of choices) {
      choice.checked = true;
      p.fire(choice, "change");
    }
    tickConfirmation(p);

    const identity = before(".hosted-ui-consent-identity");
    const app = "Hosted MCP picker runtime client";
    assert.ok(identity.includes(app));
    assert.ok(identity.includes(unverifiedAppWarning));
    assert.ok(choices.every(choice => choice.checked));
    assert.ok(p.document.querySelector('[data-service="spotify"] .hosted-ui-consent-source-mark'));
    assert.ok(!Array.from(p.form.querySelectorAll("h2")).some(heading => heading.textContent === "Types of data"));
    assert.match(before(".hosted-ui-picker-duration"), /For how long/);
    assert.ok(p.form.querySelector('input[name="grant_duration"][value="90d"]')?.checked);
    select("grant_duration", "never");
    assert.ok(p.form.querySelector('input[name="grant_duration"][value="never"]')?.checked);
    assert.equal(reason.textContent, approvalConfirmFirst);
    assert.equal(allow.disabled, true, "changing the duration requires a new confirmation");
    select("grant_duration", "24h");
    assert.ok(p.form.querySelector('input[name="grant_duration"][value="24h"]')?.checked);
    assert.equal(Array.from(p.form.querySelectorAll('input[name="grant_duration"]:checked')).length, 1, "one list: one choice at a time");
    // Nothing vouches for the app, so the sentence says "This app", as the headline says "An app".
    assert.ok((p.form.textContent ?? "").includes(approvalCopies("This app")));
  } finally {
    await p.close();
  }
});
