// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Closed vocabulary for Remote access. Nothing the owner reads outside
// Details → Diagnostics may contain: the old name "reachability", an
// underscore-joined code, a dotted capability flag or an ISO-8601 timestamp.
// Two scans enforce it: the string literals in the source files, and the text
// rendered for each main state (which also covers library and server values).
import { copySupport } from "./support-copy.fixture.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { requestReachability } from "./reachability-client.ts";
import { ERROR_MESSAGES, GENERIC_ERROR, genericErrorFor, publicError } from "./reachability-errors.ts";
import { ErrorNotice, ReachabilityFailure, RecoveryContext, toDisplayError } from "./diagnostics.tsx";
import { formatLocalTime, plain } from "./plain-text.ts";
import { ProviderSetup } from "./provider-setup.tsx";
import { ConsentDisclosures, PlainDisclosure, RuntimeRouteConsentCard, SetupApprovalCard } from "./reachability-consent.tsx";
import { diagnosticsText } from "./diagnostics.tsx";
import { setupCards } from "./setup-services.ts";
import { libraryWayFacts, trialConsentAction } from "./real-gozar-shapes.fixture.ts";
import { serviceHeading, wayWordsById } from "./way-words.ts";
import { TurnOnCard } from "./turn-on.tsx";

mock.module(new URL("./owner-password-first-setup-actions.ts", import.meta.url).href, {
  namedExports: { canOpenOwnerPasswordWindowAction: async () => true, requestOwnerPasswordWindowAction: async () => ({ ok: true }) },
});
mock.module(new URL("./reachability-client.ts", import.meta.url).href, {
  namedExports: {
    requestReachability: async () => {
      throw new Error("Use the test transport");
    },
  },
});

const banned: Array<[string, RegExp]> = [
  ["reachability", /reachability/i],
  ["underscore-joined code", /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/i],
  ["dotted flag", /\b(?:installer|privilege|secrets|runtime|host)\.[a-z]/i],
  ["ISO timestamp", /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/],
];

export function bannedIn(text: string): string[] {
  return banned.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);
}

function assertClean(label: string, text: string) {
  const hits = bannedIn(text);
  assert.deepEqual(hits, [], `${label} shows ${hits.join(", ")}:\n${text}`);
}

// ---------- 1. source literals ----------

const dir = new URL(".", import.meta.url);
const sourceFiles = [
  "remote-access-setting.tsx",
  "provider-setup.tsx",
  "sign-in.ts",
  "reachability-consent.tsx",
  "route-display.ts",
  "on-card.tsx",
  "choose-way.tsx",
  "choose-way.ts",
  "reachability-client.ts",
  "diagnostics.tsx",
  "page.tsx",
];
// JSX attributes whose value a person reads (or a screen reader announces).
const displayedAttributes = new Set(["aria-label", "placeholder", "title", "alt", "label"]);
const comparisonOperators = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);
const nonDisplayCalls = new Set(["getItem", "setItem", "removeItem", "includes", "hasOwn", "test", "startsWith", "parse"]);

export function userFacingLiterals(fileName: string, code: string): string[] {
  const kind = fileName.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, kind);
  const found: string[] = [];
  const tagOf = (node: ts.Node) =>
    ts.isJsxElement(node) ? node.openingElement.tagName.getText(source) : undefined;

  function isDisplayed(node: ts.Node): boolean {
    let insideJsxExpression = false;
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (tagOf(parent) === "Diagnostics") return false; // Details may show codes.
      if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent) || ts.isCaseClause(parent)) return false;
      if (ts.isBinaryExpression(parent) && comparisonOperators.has(parent.operatorToken.kind)) return false;
      if (ts.isCallExpression(parent)) {
        const callee = parent.expression;
        const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : callee.getText(source);
        if (nonDisplayCalls.has(name) && parent.arguments.some((arg) => arg === node || node.pos >= arg.pos && node.end <= arg.end)) {
          return false;
        }
      }
      if (ts.isJsxAttribute(parent)) {
        return displayedAttributes.has(parent.name.getText(source));
      }
      if (ts.isJsxExpression(parent)) insideJsxExpression = true;
      if (ts.isTypeNode(parent)) return false;
    }
    return insideJsxExpression || /\s/.test(literalText(node));
  }
  function literalText(node: ts.Node): string {
    return ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) ? node.text : "";
  }
  function visit(node: ts.Node) {
    if (tagOf(node) === "Diagnostics") return;
    if (ts.isJsxText(node)) {
      if (node.text.trim()) found.push(node.text.trim());
    } else if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
      if (!ts.isTypeNode(node.parent) && isDisplayed(node)) found.push(node.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return found;
}

// A literal that matches a banned shape can reach the screen through a
// variable or a lookup table, where `userFacingLiterals` cannot follow it. So
// every string literal that has a banned shape must be a comparison, a storage
// key, a code handed to the error table, or be listed here on purpose.
const nonDisplayCallsForCodes = new Set([...nonDisplayCalls, "publicError", "genericErrorFor"]);
const allowedBannedLiterals = new Set<string>([
  "reachability-errors.ts: reachability_unavailable",
  // The request path. It is a URL, never displayed.
  "reachability-client.ts: /api/reachability",
  // The sign-in address the browser is sent to; never displayed.
  "reachability-client.ts: /owner/login?return_to=",
  // The key of the host's report of its own operating system; never displayed.
  "remote-access-setting.tsx: host.platform",
]);

export function bannedLiteralsAnywhere(fileName: string, code: string): string[] {
  const kind = fileName.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, kind);
  const found: string[] = [];
  const excluded = (node: ts.Node): boolean => {
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (ts.isTypeNode(parent) || ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent) || ts.isCaseClause(parent)) return true;
      if (ts.isBinaryExpression(parent) && comparisonOperators.has(parent.operatorToken.kind)) return true;
      if (ts.isJsxElement(parent) && parent.openingElement.tagName.getText(source) === "Diagnostics") return true;
      if (ts.isCallExpression(parent)) {
        const callee = parent.expression;
        const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : callee.getText(source);
        if (nonDisplayCallsForCodes.has(name) && parent.arguments.some((arg) => node.pos >= arg.pos && node.end <= arg.end)) return true;
      }
      if (ts.isJsxAttribute(parent) && !displayedAttributes.has(parent.name.getText(source))) return true;
    }
    return false;
  };
  function visit(node: ts.Node) {
    if ((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) && bannedIn(node.text).length > 0 && !excluded(node)) {
      if (!allowedBannedLiterals.has(`${fileName}: ${node.text}`)) found.push(node.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return found;
}

test("no source literal with a banned shape can reach the screen by another route", () => {
  for (const file of sourceFiles) {
    const literals = bannedLiteralsAnywhere(file, readFileSync(new URL(file, dir), "utf8"));
    assert.deepEqual(literals, [], `${file}: banned-shape literals that are not comparisons, storage keys or listed:\n${literals.join("\n")}`);
  }
});

test("the wide scan catches a code shown through a variable or a lookup table", () => {
  const sample = `
    const shown = "owner_password_required";
    const labels = { a: "installer.execute", b: "Proof 2026-11-18T13:05:42Z" };
    const ok = result.code === "owner_password_required";
    switch (code) { case "owner_password_required": break; }
    localStorage.getItem("reachability-draft");
    publicError("configuration_stale");
    export const view = () => (<p>{shown}{labels.a}</p>);`;
  assert.deepEqual(bannedLiteralsAnywhere("sample.tsx", sample), [
    "owner_password_required",
    "installer.execute",
    "Proof 2026-11-18T13:05:42Z",
  ]);
});

test("user-facing string literals in the Remote access files use the closed vocabulary", () => {
  for (const file of sourceFiles) {
    const literals = userFacingLiterals(file, readFileSync(new URL(file, dir), "utf8"));
    assert.ok(file === "route-display.ts" || file === "reachability-client.ts" || literals.length > 0, `${file}: no literals found; the scanner is broken`);
    for (const literal of literals) assertClean(`${file}: "${literal}"`, literal);
  }
});

test("the scanner flags each banned shape and ignores codes used only in logic", () => {
  const sample = `
    const a = result.code === "owner_password_required";
    localStorage.getItem("reachability-draft");
    export const view = () => (
      <section aria-label="Remote access" className="grid gap-3 reachability">
        <p>owner_password_required</p>
        <p>{"installer.execute: false"}</p>
        <p>{cond ? "Off" : "Proof: 2026-11-18T13:05:42.477Z"}</p>
        <p>Reachability could not complete.</p>
        <Diagnostics><p>owner_password_required</p></Diagnostics>
      </section>
    );`;
  const found = userFacingLiterals("sample.tsx", sample);
  assert.deepEqual(found, [
    "Remote access",
    "owner_password_required",
    "installer.execute: false",
    "Off",
    "Proof: 2026-11-18T13:05:42.477Z",
    "Reachability could not complete.",
  ]);
  assert.deepEqual(bannedIn("owner_password_required"), ["underscore-joined code"]);
  assert.deepEqual(bannedIn("installer.execute: false"), ["dotted flag"]);
  assert.deepEqual(bannedIn("2026-11-18T13:05:42.477Z"), ["ISO timestamp"]);
  assert.deepEqual(bannedIn("Reachability"), ["reachability"]);
  assert.deepEqual(bannedIn("Works from the internet · checked 1:05\u00a0PM · 127.0.0.1:37807 · localhost.run"), []);
});

// ---------- 2. display boundary and error table ----------

test("plain() removes codes, flags, ISO times and the old name from library text", () => {
  const options = { language: "en-US", zone: "UTC", now: Date.parse("2026-11-18T12:00:00Z") };
  assert.equal(plain("owner_password_required", options), "owner password required");
  assert.equal(plain("needs-provider-call", options), "needs provider call");
  assert.equal(plain("installer.execute: false", options), "installer execute: false");
  assert.equal(plain("Reachability choices", options), "Remote access choices");
  assert.match(plain("seen 2026-11-18T13:05:42.477Z", options), /^seen 1:05.PM$/);
  assert.match(plain("seen 2026-11-19T13:05:00Z", options), /^seen Nov\u00a019, 1:05.PM$/);
  assert.equal(plain("Open https://owner.example.invalid/x and localhost.run", options), "Open https://owner.example.invalid/x and localhost.run");
  assert.equal(formatLocalTime("not a time", { language: "en-US", zone: 0 }), "Time not available");
});

test("plain() leaves URLs, host names, addresses, queries and commands alone", () => {
  const options = { language: "en-US", zone: "UTC", now: Date.parse("2026-11-18T12:00:00Z") };
  for (const value of [
    "host.example.com",
    "secrets.example.com",
    "localhost.run",
    "127.0.0.1:37807",
    "https://owner.example.invalid/x?since=2026-11-18T13:05:42Z",
    "reset_password?client_id=abc&scope=read_only",
    "Open reset_password?client_id=abc in a browser",
    "Run ./install_helper --target=host.example.com",
    "user@host.example.com",
    "my_api_key_name=value",
  ]) {
    assert.equal(plain(value, options), value);
  }
  // A code on its own, or a whole word of one, is still rewritten.
  assert.equal(plain("Fix needs_provider_call now", options), "Fix needs provider call now");
});

test("what the relay library wrote about a cause never reaches the page, only the support details", async () => {
  const instructions = "Open reset_password?client_id=abc on host.example.com and run ./install_helper --target=127.0.0.1:37807";
  const copyRoute = {
    ...route,
    binding: { ...route.binding, remedy: { id: "verify-trial", label: "Fix", instructions, disclosure: { text: "" } } },
    facts: [{ id: "v", group: "address", label: "Address", known: true, value: "host.example.com", source: "provider", asOf: null }],
  };
  await withScreen(world({ "/state": ok({ routes: [copyRoute], reasons: {}, lifecycle: lifecycle("stale"), starting: false }) }), async ({ container }) => {
    const copy = container.cloneNode(true) as Element;
    for (const node of copy.querySelectorAll("[data-diagnostics]")) node.remove();
    assert.ok(!(copy.textContent ?? "").includes(instructions), copy.textContent ?? "");
    assert.ok((await copySupport(container)).includes(instructions), "the library's text is kept for support");
  });
  const html = renderToStaticMarkup(
    createElement(TurnOnCard, {
      busy: false,
      changed: null,
      review: { id: "r", kind: "route", candidate: {
        display: { label: "Service" },
        consent: {
          facts: [{ id: "v", group: "address", label: "Address", known: true, value: "host.example.com", source: "provider", asOf: null }],
          disclosures: {},
          consentFactsDigest: "d",
          scope: { kind: "route", query: { target: "127.0.0.1:37807", expectedOrigin: "https://abc.example.invalid" } },
        },
        consentFactsDigest: "d",
        facts: [],
      } } as never,
      onTurnOn: () => {},
    })
  );
  assert.ok(html.includes(">host.example.com<"), html);
});

test("every error message is plain, and an unknown code gets the generic message", () => {
  for (const [code, message] of Object.entries(ERROR_MESSAGES)) assertClean(`message for ${code}`, message);
  assertClean("generic message", GENERIC_ERROR);
  assert.equal(publicError("some_future_code", "server sentence").message, GENERIC_ERROR);
  assert.equal(publicError("some_future_code", "server sentence").serverMessage, "server sentence");
  assert.equal(publicError(undefined).message, GENERIC_ERROR);
  assert.equal(publicError("toString").message, GENERIC_ERROR);
  // RAISE rule 4: the failure sentence now ends with a plain next step.
  assert.equal(publicError("host_path_too_long").message, "The folder DataConnect keeps remote access files in has a path that is too long. Copy the details for support to see the folder, the longest path allowed and the setting that moves it.");
});

test("error sentences stay plain and end with a next step", () => {
  const forbidden = /\b(?:grant|client|bearer|scope|token|run|stream|connector|manifest|projection|cursor|trace|verdict|coverage|fleet|subscription|exporter|provider\s+app|oauth|pkce|dcr|jwks)\b/i;
  const nextStep = /^(?:try|copy|set|enter|turn|fix|ask|reload|wait|unlock|choose|quit|check|open|finish|change|save|restart|review)\b/i;
  // RAISE rule 4: error copy appears outside Details, so keep every mapped sentence in the plain vocabulary and end with an action.
  for (const [code, message] of Object.entries(ERROR_MESSAGES)) {
    assert.doesNotMatch(message, forbidden, `${code}: ${message}`);
    const lastSentence = message.match(/[^.!?]+[.!?]$/)?.[0].trim() ?? message;
    assert.match(lastSentence, nextStep, `${code} does not end with a next step: ${message}`);
  }
});

// ---------- 3. rendered states ----------

type Result = Awaited<ReturnType<typeof requestReachability>>;
type Handler = (url: string, body?: Record<string, unknown>) => Result;
const ok = (data: unknown): Result => ({ ok: true, data });
const fail = (code: string, serverMessage = "The reachability operation could not complete. Review its current state before retrying."): Result => ({
  ok: false,
  ...publicError(code, serverMessage),
});

const isoA = "2026-11-18T13:00:01.000Z";
const isoB = "2026-11-18T13:05:42.477Z";
const provider = (providerId: string, label: string, reach: string) => ({
  providerId,
  ...libraryWayFacts(providerId),
  label,
  reach,
  transport: "https_tunnel",
  availability: {
    session: { state: "available", reason: "" },
    durable: { state: "action-required", reason: "provider_action_required" },
    attached: { state: "detect-only", reason: "http-https-only-in-0.4; raw passthrough deferred" },
  },
  configuration: { revision: "r1", actions: [], inputRequirements: [], values: {}, credentials: {} },
  facts: [],
  prerequisites: [
    {
      id: "installer.execute",
      label: "installer_execute ready",
      state: "present",
      observedAt: isoA,
      remedy: { label: "Fix_it", instructions: "Install the helper, then check again.", disclosure: { text: "" } },
      version: { known: false, reason: "host-supervisor-unavailable" },
    },
  ],
});
const route = {
  handle: { id: "route-1", generation: 1, kind: "route" },
  origin: "https://abc.example.invalid",
  binding: {
    authority: "host_authority",
    remedy: { label: "Fix_binding", instructions: "Reconnect the helper.", disclosure: { text: "" } },
    target: { known: false, reason: "effective-target-not-observed" },
  },
  cleanup: { state: "none", nextAction: null },
  facts: [
    { id: "f1", group: "address_conditions", label: "tls_termination", known: false, reason: "needs-provider-call", source: "provider_library", asOf: isoA },
    { id: "f2", group: "cost", label: "Cost", known: true, value: "free", source: "provider", asOf: null },
  ],
  hostConfiguration: { target: { known: true, value: "127.0.0.1:37807" } },
  routeState: "verified",
  state: "usable",
  verification: {
    status: "verified",
    vantage: "public",
    observedAt: isoB,
    validUntil: { known: true, value: "2026-11-18T13:06:00.000Z" },
  },
};
const lifecycle = (phase: string) => ({ handle: route.handle, phase, confinement: { known: false }, cleanup: "none", stopRequested: false });
const host = {
  known: true,
  value: {
    revision: "h1",
    mode: "off",
    port: { known: true, value: 37807 },
    password: { known: true, value: false },
    target: { known: true, value: "127.0.0.1:37807" },
  },
};
function world(overrides: Partial<Record<string, Result>> = {}): Handler {
  const table: Record<string, Result> = {
    "/catalog": ok({
      catalogRevision: "c1",
      observedAt: isoA,
      schemaVersion: 1,
      providers: [
        provider("localhost-run", "Tunnel for reachability", "internet"),
        provider("p-lan", "Local network", "lan"),
      ],
    }),
    "/state": ok({
      routes: [route],
      reasons: { "route-1": "proof_refresh_unsupported" },
      lifecycle: lifecycle("stale"),
      operations: [
        { operationId: "op-1", stage: "unknown-possibly-live", failureCode: "host_path_too_long", recovery: { available: true, reason: "route_reconciliation_required" } },
      ],
      starting: false,
    }),
    "/host-settings": ok(host),
    "/host-capabilities": ok({
      "host.platform": { known: true, value: "linux" },
      "installer.execute": { known: true, value: false },
      "runtime.durable": { known: false, reason: "host-capability-undeclared" },
    }),
    ...overrides,
  };
  return (url) => table[url.split("?")[0]!] ?? fail("route_not_found");
}

const readyCandidate = {
  providerId: "localhost-run",
  display: { label: "Tunnel service", description: "", needs: "" },
  consentFactsDigest: "digest-1",
  expiresAt: "2999-01-01T00:00:00.000Z",
  eligible: true,
  facts: [{ id: "cost", group: "cost", label: "Cost", known: true, value: "free", source: "provider", asOf: null }],
  consent: {
    consentFactsDigest: "digest-1",
    scope: {
      kind: "route",
      query: { target: "127.0.0.1:37807", expectedOrigin: null, usage: { kind: "session", lifetimeMs: 3_600_000 } },
    },
    facts: [{ id: "cost", group: "cost", label: "Cost", known: true, value: "free", source: "provider", asOf: null }],
    disclosures: {
      // The temporary address's claim, as the library makes it: the service reads the traffic, ending the secure connection.
      traffic: { tlsTermination: "provider", providerCanReadPayload: true },
      cost: { kind: "free", summary: "Free" },
      address: { stability: "ephemeral" },
    },
  },
};
const readyDraft = { draftId: "d-1", configuration: { revision: "r2", actions: [], inputRequirements: [], values: {}, credentials: {} } };
// An idle host with a ready review, so the card opens at Turn on.
const readyWorld = (overrides: Partial<Record<string, Result>> = {}) =>
  world({
    "/state": ok({ routes: [], reasons: {}, starting: false }),
    "/drafts": ok(readyDraft),
    "/drafts/d-1/commit": ok(readyDraft.configuration),
    "/drafts/d-1/review": ok({ id: "rev-1", kind: "route", candidate: readyCandidate }),
    ...overrides,
  });

function visibleText(container: Element): string {
  const clone = container.cloneNode(true) as Element;
  for (const node of clone.querySelectorAll("[data-diagnostics]")) node.remove();
  // Only disclosure leaf values are opaque evidence; labels and all other copy stay scanned.
  for (const node of clone.querySelectorAll("[data-consent-value]")) node.remove();
  const attributes = [...clone.querySelectorAll("[aria-label],[placeholder],[title]")].flatMap((node) =>
    ["aria-label", "placeholder", "title"].map((name) => node.getAttribute(name) ?? "")
  );
  return [clone.textContent ?? "", ...attributes].join("\n");
}

async function withScreen<T>(
  handler: Handler,
  run: (screen: { container: Element; act: typeof act; settle: () => Promise<void> }) => Promise<T>,
  technical = false,
  url = "http://localhost"
): Promise<T> {
  const dom = new JSDOM('<div id="root"></div>', { url });
  Object.assign(globalThis, {
    React,
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
    localStorage: dom.window.localStorage,
    sessionStorage: dom.window.sessionStorage,
    // The shared Button reads these as globals when it mounts.
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
  });
  const { RemoteAccessSetting } = await import("./remote-access-setting.tsx");
  const container = dom.window.document.querySelector("#root")!;
  const root = createRoot(container);
  const request = (async (url: string, body?: Record<string, unknown>) => handler(url, body)) as typeof requestReachability;
  try {
    await act(async () => root.render(createElement(RemoteAccessSetting, { request, appVersion: "0.0.0-test", technical })));
    return await run({ container, act, settle: () => act(async () => {}) });
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
}

test("the main state, with library and server values full of codes, shows none", async () => {
  await withScreen(world(), async ({ container }) => {
    const text = visibleText(container);
    assertClean("main state", text);
    assert.match(text, /Remote access/);
    assert.match(text, /Needs you/);
    assert.match(text, /We lost track of the address\. It may still be on\./);
    assert.match(text, /has a path that is too long/);
    assert.match(text, /Works from the internet · checked (just now|\d+ (minutes?|hours?|days?) ago|yesterday|[A-Z][a-z]{2}\u00a0\d+)/);
    assert.doesNotMatch(text, /Staged configuration|Reload draft|Commit and review route|Host settings/);
    // Host internals live under Details.
    const details = await copySupport(container);
    assert.doesNotMatch(container.textContent ?? "", /installer\.execute/);
    assert.match(details, /127\.0\.0\.1:37807/);
  });
});

test("the default way opens at Turn on, in plain words, with no old setup screens", async () => {
  await withScreen(readyWorld(), async ({ container, settle }) => {
    await settle();
    const text = visibleText(container);
    assertClean("ready to turn on", text);
    // RAISE rule 2: the first choice names the person's outcome instead of a setup step.
    assert.match(text, /Choose a way/);
    assert.match(text, /Temporary address/);
    // One line per kind under the caption naming the selected way.
    assert.match(text, /For Temporary address:/);
    assert.match(text, /People who open the address must sign in with your password\. Apps also need your permission\./);
    assert.match(text, /The service that provides the temporary address can see what passes through\./);
    assert.match(text, /Free\. The address changes each time\./);
    assert.doesNotMatch(text, /turns off by itself/i);
    assert.doesNotMatch(text, /\b\d+\s*(seconds?|minutes?|hours?)\b|1 hour|15 minutes/);
    assert.match(text, /Turn on remote access/);
    // The redesign dropped the framed "Step 2 of 2 / Turn on" heading; the ways list stands alone.
    assert.doesNotMatch(text, /Step 2 of 2/);
    assert.doesNotMatch(text, /Continue setup|Staged configuration|Reload|Start setup|Save and review|Discard|Review reachability|Apply reachability/);
    assert.doesNotMatch(text, /\b(draft|route|attached|session|durable)\b/i);
    assert.equal(container.querySelector('input[type="checkbox"]'), null, "there is no approval checkbox");
  });
});

const pausedWords = [
  ["no_network", "DataConnect can’t find a network on this computer that “Same Wi-Fi only” can use right now. It turns back on by itself when there is one."],
  ["public_address", "This network gave this computer an address that “Same Wi-Fi only” can’t use. It turns back on by itself when this computer is on your own network again."],
] as const;

for (const [reason, sentence] of pausedWords) {
  test(`Settings shows Paused and the exact Same Wi-Fi reason: ${reason}`, async () => {
    const selected = { ...host, value: { ...host.value, mode: "lan", lanPaused: reason } };
    await withScreen(readyWorld({ "/host-settings": ok(selected) }), async ({ container, settle }) => {
      await settle();
      const notice = [...container.querySelectorAll('[role="status"]')]
        .find((part) => part.firstElementChild?.textContent === "Paused");
      assert.ok(notice);
      assert.equal(notice.lastElementChild?.textContent?.trim(), sentence);
      const buttons = [...container.querySelectorAll("button")].map((button) => button.textContent);
      assert.ok(buttons.includes("Turn off"));
      assert.ok(buttons.includes("Choose another way"));
      assert.equal(container.querySelector('[aria-label="Turn on remote access"]'), null);
    });
  });
}

for (const choice of ["Turn off", "Choose another way"]) {
  test(`paused Same Wi-Fi only: ${choice} uses the revision-checked off mutation`, async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    let paused = true;
    const fallback = readyWorld();
    const handler: Handler = (url, body) => {
      if (body) calls.push({ url, body });
      if (url !== "/host-settings") return fallback(url, body);
      if (body) {
        paused = false;
        return ok({ ...host.value, revision: "off-h2" });
      }
      return ok(paused ? { ...host, value: { ...host.value, mode: "lan", lanPaused: "no_network" } } : host);
    };
    await withScreen(handler, async ({ container, act, settle }) => {
      await settle();
      assert.equal(calls.length, 0, "the paused screen must not prepare or start another route");
      const button = [...container.querySelectorAll<HTMLButtonElement>("button")]
        .find((item) => item.textContent === choice);
      assert.ok(button);
      await act(async () => button.click());
      await settle();
      const off = { url: "/host-settings", body: { expectedRevision: "h1", mode: "off", port: null, acknowledgeDisconnect: true } };
      assert.deepEqual(calls.find((call) => call.url === "/host-settings"), off);
      assert.doesNotMatch(visibleText(container), /can’t find a network on this computer/);
      if (choice === "Choose another way") {
        assert.ok(container.querySelector('[aria-label="Turn on remote access"] input[type="radio"]'));
        assert.deepEqual(calls, [off], "choosing to see ways must not prepare or start any route");
      }
    });
  });
}

for (const passwordSet of [true, false]) {
  test(`Choose another way survives the desktop remount without preparing a way (password ${passwordSet ? "set" : "missing"})`, async () => {
    const writes: string[] = [];
    let paused = true;
    let pathAtOff = "";
    const fallback = readyWorld({ "/state": ok({ routes: [], reasons: {}, starting: false, passwordSet }) });
    const handler: Handler = (url, body) => {
      if (body) writes.push(url);
      if (url !== "/host-settings") return fallback(url, body);
      if (body) {
        assert.equal(body.mode, "off");
        const { pathname, search, hash } = window.location;
        pathAtOff = pathname + search + hash;
        paused = false;
        return ok({ ...host.value, revision: "off-h2" });
      }
      return ok(paused ? { ...host, value: { ...host.value, mode: "lan", lanPaused: "no_network" } } : host);
    };
    const offeredWays = (container: Element) => [
      ...container.querySelectorAll<HTMLInputElement>('[aria-label="Turn on remote access"] input[type="radio"]'),
    ].map(({ value, checked }) => ({ value, checked }));
    const beforeRestart = await withScreen(handler, async ({ container, act, settle }) => {
      const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === "Choose another way");
      assert.ok(button);
      await act(async () => button.click());
      await settle();
      const ways = offeredWays(container);
      assert.ok(ways.length > 0, "the list is open");
      assert.ok(ways.every(({ checked }) => !checked), "Off did not choose another way");
      return ways;
    }, false, "http://localhost/settings/remote-access?keep=1#remote-access");
    // withScreen unmounts and closes the old document. Recreate the URL the
    // desktop captured at the write, on a different origin like a new port.
    const returnUrl = new URL(pathAtOff, "http://127.0.0.1:19541");
    assert.equal(returnUrl.searchParams.get("keep"), "1");
    assert.equal(returnUrl.hash, "#remote-access");
    await withScreen(handler, async ({ container, settle }) => {
      await settle();
      assert.deepEqual(offeredWays(container), beforeRestart, "same list and no new selection after the remount");
      assert.deepEqual(writes, ["/host-settings"], "no draft, setup or route starts without another choice");
    }, false, returnUrl.href);
  });
}

test("clearing a port asks before it acknowledges that remote access may stop", async () => {
  const calls: Array<{ url: string; body?: Record<string, unknown> }> = [];
  const handler: Handler = (url, body) => {
    calls.push({ url, ...(body ? { body } : {}) });
    return url === "/state"
      ? ok({ routes: [], reasons: {}, starting: false })
      : url === "/host-settings"
        ? body
          ? ok({ ...host.value, port: { known: true, value: 4567 } })
          : ok({ ...host, value: { ...host.value, port: { known: true, value: 4567 } } })
        : world()(url, body);
  };
  await withScreen(handler, async ({ container, act, settle }) => {
    await settle();
    assert.equal(container.querySelector("details"), null);
    const save = [...container.querySelectorAll("button")].find((item) => item.textContent === "Save port")!;
    await act(async () => save.click());
    await settle();
    assert.match(container.textContent ?? "", /Saving this port will stop existing remote access addresses/);
    assert.equal(calls.filter((call) => call.url === "/host-settings" && call.body).length, 0);
    // RAISE rule 5: Cancel leaves the host settings unchanged until the owner confirms the warning.
    const cancel = [...container.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find((item) => item.textContent === "Cancel")!;
    await act(async () => cancel.click());
    await settle();
    assert.equal(calls.filter((call) => call.url === "/host-settings" && call.body).length, 0);
    const saveAgain = [...container.querySelectorAll("button")].find((item) => item.textContent === "Save port")!;
    await act(async () => saveAgain.click());
    await settle();
    const confirm = [...container.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find((item) => item.textContent === "Save port")!;
    await act(async () => confirm.click());
    await settle();
    assert.deepEqual(calls.find((call) => call.url === "/host-settings" && call.body)?.body, {
      expectedRevision: "h1",
      mode: "off",
      port: null,
      acknowledgeDisconnect: true,
    });
  }, true);
});

test("a failed first load says what to do, keeps the code in Details, and clears on the next good load", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let healthy = false;
  const handler = world();
  await withScreen(
    (url, body) => (healthy ? handler(url, body) : fail("owner_password_required")),
    async ({ container, act: run }) => {
      const text = visibleText(container);
      assertClean("failed load", text);
      assert.match(text, /Set a password first/);
      // The service answered, so it is reachable: the paused line says why changes wait.
      assert.doesNotMatch(text, /Can't reach DataConnect's background service/);
      assert.doesNotMatch(text, /Changes are paused until remote access can be checked\./);
      const details = (await copySupport(container.querySelector("[role=alert]")!));
      assert.match(details, /Code: owner_password_required/);
      assert.match(details, /App version: 0\.0\.0-test/);
      assert.match(details, /Server message: The reachability operation/);
      assert.ok([...container.querySelectorAll("button")].some((node) => ["Copy details for support", "Copied"].includes(node.textContent ?? "")));
      healthy = true;
      await run(async () => t.mock.timers.tick(3000));
      assert.equal(container.querySelector("[role=alert]"), null, "the load error stays after a good load");
    }
  );
});

// Saving the password restarts the service, so the polls around it get no answer.
test("reads that get no answer while the service restarts show the paused line with Details, never an error card", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let mode: "service_unreachable" | "thrown" | "healthy" = "service_unreachable";
  const handler = world();
  await withScreen(
    (url, body) => {
      if (mode === "healthy") return handler(url, body);
      if (mode === "thrown") throw new Error("fetch failed");
      return fail(mode);
    },
    async ({ container, act: run }) => {
      for (const [next, code] of [["thrown", "service_unreachable"], ["healthy", "client_error"]] as const) {
        const text = visibleText(container);
        assert.equal(container.querySelector("[role=alert]"), null, `${mode}: no error card`);
        assert.match(text, /Can't reach DataConnect's background service\. Changes are paused\./, mode);
        assert.doesNotMatch(text, /couldn't turn on|isn't running/, mode);
        const details = await copySupport(container.querySelector("[role=status]")!);
        assert.match(details, new RegExp(`Code: ${code}`), `${mode}: the code stays under Details`);
        mode = next;
        await run(async () => t.mock.timers.tick(3000));
      }
      const text = visibleText(container);
      assert.doesNotMatch(text, /Can't reach DataConnect's background service/, "a good read clears it");
      const turnOff = [...container.querySelectorAll("button")].find((node) => node.textContent === "Turn off");
      assert.ok(turnOff && !(turnOff as HTMLButtonElement).disabled, "changes are possible again after a good read");
    }
  );
});

test("a read the service answers with its generic error shows a card that says it couldn't check", async () => {
  await withScreen(world({ "/state": fail("reachability_unavailable") }), async ({ container }) => {
    const alert = container.querySelector("[role=alert]")!;
    // RAISE rule 6: a failed state has one plain sentence and one next step.
    assert.equal(alert.querySelector(":scope > p")?.textContent, "We couldn't check remote access.");
    assert.ok([...alert.querySelectorAll("button")].some((button) => button.textContent === "Try again"));
    assert.match(await copySupport(alert), /Code: reachability_unavailable/);
    const text = visibleText(container);
    assert.doesNotMatch(text, /couldn't turn on/);
    // The service answered, so the paused line must not say it can't be reached.
    assert.doesNotMatch(text, /Can't reach DataConnect's background service/);
    assert.doesNotMatch(text, /Changes are paused until remote access can be checked\./);
  });
});

test("a read the service answers with a specific error is shown even when another read got no answer", async () => {
  await withScreen(world({ "/catalog": fail("service_unreachable"), "/state": fail("host_path_too_long") }), async ({ container }) => {
    const alert = container.querySelector("[role=alert]")?.textContent ?? "";
    assert.match(alert, /has a path that is too long/);
    assert.doesNotMatch(visibleText(container), /Can't reach DataConnect's background service/);
  });
});

test("a read the service answers with a specific error is shown even when another read throws", async () => {
  const handler = world({ "/state": fail("host_path_too_long") });
  await withScreen(
    ((url: string, body?: Record<string, unknown>) => {
      if (url.startsWith("/catalog")) throw new Error("fetch failed");
      return handler(url, body);
    }) as unknown as Handler,
    async ({ container }) => {
      const alert = container.querySelector("[role=alert]")?.textContent ?? "";
      assert.match(alert, /has a path that is too long/);
      assert.doesNotMatch(visibleText(container), /Can't reach DataConnect's background service/);
      const details = await copySupport(container.querySelector("[role=alert]")!);
      assert.match(details, /Code: client_error/, "the thrown read keeps its code under Details");
    }
  );
});

test("an older poll that throws after a newer good poll does not pause the card again", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const handler = world();
  let rejectFirst: (reason: Error) => void = () => undefined;
  let polls = 0;
  await withScreen(
    ((url: string, body?: Record<string, unknown>) => {
      if (url.startsWith("/catalog") && ++polls === 1) {
        return new Promise<never>((_, reject) => {
          rejectFirst = reject;
        });
      }
      return handler(url, body);
    }) as unknown as Handler,
    async ({ container, act: run }) => {
      await run(async () => t.mock.timers.tick(3000));
      assert.doesNotMatch(visibleText(container), /Can't reach DataConnect's background service/, "the newer poll landed");
      await run(async () => rejectFirst(new Error("fetch failed")));
      assert.doesNotMatch(visibleText(container), /Can't reach DataConnect's background service/, "the late failure is dropped");
    }
  );
});

test("an unknown error code shows the generic message, and an action error survives a later load", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const handler = readyWorld({ "/operations": fail("brand_new_server_code") });
  await withScreen(handler, async ({ container, act: run, settle }) => {
    await failFirstAction(container, run, settle);
    const text = visibleText(container);
    assertClean("action error", text);
    // RAISE rule 6: the failed sentence and its one next step are separate.
    assert.equal(container.querySelector('[role="alert"] > p')?.textContent, "Remote access couldn't turn on.");
    assert.ok([...container.querySelectorAll('[role="alert"] button')].some((button) => button.textContent === "Try again"));
    assert.ok((await copySupport(container.querySelector("[role=alert]")!)).includes("brand_new_server_code"));
    await run(async () => t.mock.timers.tick(3000));
    assert.ok(container.querySelector("[role=alert]"), "an action error should stay until the next action");
  });
});

test("setup, approval and consent cards show no codes, flags or ISO times", () => {
  const facts = [
    { id: "f", group: "tls_termination", label: "metadata_visible_to", known: false, reason: "needs-provider-call", source: "provider_library", asOf: isoA },
    { id: "g", group: "cost", label: "Cost", known: true, value: "free", source: "x", asOf: null },
  ];
  const disclosures = { requiresPrivilege: false, expires_at: isoB, "installer.execute": "needs_provider_call", note: "Reachability" };
  const consent = { facts, disclosures, consentFactsDigest: "d", scope: { kind: "route", query: { target: "127.0.0.1:37807", expectedOrigin: "https://abc.example.invalid" } } };
  const html = [
    renderToStaticMarkup(
      createElement(TurnOnCard, { busy: false, changed: null, review: { id: "r", kind: "route", candidate: { consent, consentFactsDigest: "d", facts: [], display: { label: "Service" } } } as never, onTurnOn: () => {} })
    ),
    renderToStaticMarkup(
      createElement(RuntimeRouteConsentCard, {
        review: { ...consent, scope: consent.scope, expiresAt: "2999-01-01T00:00:00.000Z" } as never,
        onApprove: () => {},
      })
    ),
    renderToStaticMarkup(
      createElement(SetupApprovalCard, {
        action: {
          id: "a",
          label: "Allocate_workshop",
          digest: "x",
          disclosure: { revision: "1", text: "", links: [] },
          consent: { ...consent, scope: { kind: "setup", actionId: "a", actionDigest: "x", disclosureRevision: "1" } },
        } as never,
        onApprove: () => {},
      })
    ),
  ];
  // RAISE rule 1: changed route details use a separate approval action label.
  assert.match(html[1] ?? "", /Approve again/);
  assert.match(html[1] ?? "", /I approve this connection again\./);
  assert.doesNotMatch(html[1] ?? "", /changed details|new details/, "the approval claims no change");
  assert.match(html[1] ?? "", /DataConnect asks you to approve this connection again\. Nothing about it has changed unless it says so below\./);
  assert.doesNotMatch(html[1] ?? "", /Turn on again/);
  for (const markup of html) {
    const dom = new JSDOM(`<div id="r">${markup}</div>`);
    assertClean("consent card", visibleText(dom.window.document.querySelector("#r")!));
  }
});

test("setup status cards show no codes in any state", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true, localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, HTMLButtonElement: dom.window.HTMLButtonElement });
  const container = dom.window.document.querySelector("#root")!;
  const reservation = {
    operationId: "o-1",
    providerId: "p-1",
    draftId: "d-1",
    providerLabel: "Tunnel for reachability",
    actionId: "a",
    expectedConfigurationRevision: "c",
    usage: "session",
  };
  const states = ["authorization-required", "pending", "denied", "expired", "blocked", "reconciling", "complete", "cancelled"];
  try {
    for (const state of states) {
      const request = (async () =>
        ok({
          operationId: "o-1",
          revision: 1,
          state,
          resources: [{ handle: "h", label: "dns_record", ownership: "created_by_setup", removal: "required" }],
          scope: { draftId: "d-1", configurationRevision: "c" },
          evidence: { known: true, value: { summary: `Checked ${isoA}` } },
          nextAction: null,
        })) as unknown as typeof requestReachability;
      const root = createRoot(container);
      await act(async () =>
        root.render(createElement(ProviderSetup, { reservation, request, disabled: false, acknowledgeDisconnect: false, onChange: async () => {}, onReadiness: () => {} }))
      );
      assertClean(`setup state ${state}`, visibleText(container));
      await act(async () => root.unmount());
    }
    const root = createRoot(container);
    const failing = (async () => fail("setup_required")) as unknown as typeof requestReachability;
    await act(async () =>
      root.render(createElement(ProviderSetup, { reservation, request: failing, disabled: false, acknowledgeDisconnect: false, onChange: async () => {}, onReadiness: () => {} }))
    );
    const text = visibleText(container);
    assertClean("setup error", text);
    assert.match(text, /A step is needed before remote access can turn on/);
    await act(async () => root.unmount());
  } finally {
    dom.window.close();
  }
});

// ---------- 4. polls and actions ----------

// Presses Turn on, which the test host refuses.
async function failFirstAction(container: Element, run: typeof act, settle: () => Promise<void>) {
  await settle();
  const turnOn = [...container.querySelectorAll("button")].find((node) => node.textContent === "Turn on remote access")!;
  await run(async () => turnOn.click());
  await settle();
  const confirm = [...container.querySelectorAll("button")].find((node) => node.textContent === "Continue turning on")!;
  await run(async () => confirm.click());
  await settle();
}
const alertText = (container: Element) => container.querySelector("[role=alert]")?.textContent ?? "";

test("a failed background poll does not replace an action error, and a good poll does not erase it", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let catalog: Result | null = null;
  const base = readyWorld({ "/operations": fail("brand_new_server_code") });
  const handler: Handler = (url, body) => (url.startsWith("/catalog") && catalog ? catalog : base(url, body));
  await withScreen(handler, async ({ container, act: run, settle }) => {
    await failFirstAction(container, run, settle);
    assert.match(alertText(container), /couldn.t turn on/);
    catalog = fail("owner_password_required");
    await run(async () => t.mock.timers.tick(3000));
    await settle();
    assert.match(alertText(container), /couldn.t turn on/, "the poll failure took over the action error");
    assert.doesNotMatch(alertText(container), /Set a password first/);
    catalog = null;
    await run(async () => t.mock.timers.tick(3000));
    await settle();
    assert.match(alertText(container), /couldn.t turn on/, "a good poll erased the action error");
  });
});

test("a poll that started before an action cannot overwrite the action's error when it lands late", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let release: (value: Result) => void = () => {};
  let hold = false;
  const base = readyWorld({ "/operations": fail("brand_new_server_code") });
  const handler = ((url: string, body?: Record<string, unknown>) => {
    if (hold && url.startsWith("/catalog")) {
      hold = false;
      return new Promise<Result>((resolve) => {
        release = resolve;
      });
    }
    return base(url, body);
  }) as unknown as Handler;
  await withScreen(handler, async ({ container, act: run, settle }) => {
    hold = true;
    await run(async () => t.mock.timers.tick(3000)); // poll starts and waits
    await failFirstAction(container, run, settle); // the action fails meanwhile
    assert.match(alertText(container), /couldn.t turn on/);
    await run(async () => release(fail("owner_password_required"))); // the old poll lands late, as a failure
    await settle();
    assert.match(alertText(container), /couldn.t turn on/);
    assert.doesNotMatch(alertText(container), /Set a password first/);
  });
});

test("polls that finish out of order apply the newest answer only", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const releases: Array<(value: Result) => void> = [];
  let stateCalls = 0;
  // No ways, so the page runs no preparation of its own to confuse the poll count.
  const base = world({ "/state": ok({ routes: [], reasons: {}, starting: false }), "/catalog": ok({ catalogRevision: "c1", observedAt: isoA, schemaVersion: 1, providers: [] }) });
  const closed = ok({
    routes: [],
    reasons: {},
    lifecycle: { handle: null, phase: "idle", confinement: { known: false }, cleanup: "unconfirmed", stopRequested: false },
    starting: false,
  });
  const handler = ((url: string, body?: Record<string, unknown>) => {
    if (url !== "/state") return base(url, body);
    stateCalls += 1;
    if (stateCalls === 2) return new Promise<Result>((resolve) => releases.push(resolve)); // older poll, slow
    if (stateCalls === 3) return closed; // newer poll, fast
    return base(url, body);
  }) as unknown as Handler;
  await withScreen(handler, async ({ container, act: run, settle }) => {
    await run(async () => t.mock.timers.tick(3000)); // poll 2 starts and waits
    await run(async () => t.mock.timers.tick(3000)); // poll 3 finishes first
    await settle();
    assert.match(visibleText(container), /couldn.t confirm that your address closed/i);
    await run(async () => releases[0]!(ok({ routes: [], reasons: {}, starting: false }))); // the older answer lands last
    await settle();
    assert.match(visibleText(container), /couldn.t confirm that your address closed/i, "an older poll overwrote a newer one");
  });
});

test("the fallback error names the action that failed", async () => {
  assert.match(publicError("brand_new", undefined, "turn-off").message, /couldn.t turn off\. It may still be on/);
  assert.match(publicError("brand_new", undefined, "check").message, /couldn.t check remote access/);
  assert.match(publicError("brand_new").message, /couldn.t turn on/);
  for (const action of ["turn-on", "turn-off", "check", "change"] as const) assertClean(`fallback ${action}`, genericErrorFor(action));
  // A known code keeps its own sentence whatever the action.
  assert.equal(publicError("host_path_too_long", undefined, "turn-off").message, ERROR_MESSAGES.host_path_too_long);
  // A fallback fixed before the action was known is reworded for it.
  const fixed = toDisplayError(new ReachabilityFailure({ ...publicError("brand_new"), serverMessage: "x" }), "action", undefined, "turn-off");
  assert.match(fixed.message, /turn off/);
  assert.match(toDisplayError(new Error("boom"), "action", undefined, "check").message, /check remote access/);
});

test("a failed turn off says so on screen", async () => {
  const stop = fail("brand_new_server_code");
  const handler: Handler = (url, body) =>
    url.includes("/stop") ? stop : world()(url, body);
  await withScreen(handler, async ({ container, act: run, settle }) => {
    const press = async (label: RegExp) => {
      const dialog = container.querySelector('[role="alertdialog"]');
      const buttons = [...(dialog?.querySelectorAll("button") ?? container.querySelectorAll("button"))];
      const button = (dialog ? buttons.find((node) => label.test(node.textContent ?? "")) : buttons.findLast((node) => label.test(node.textContent ?? "")))
        ?? [...container.querySelectorAll("button")].findLast((node) => label.test(node.textContent ?? ""));
      assert.ok(button, `no button matching ${label}`);
      await run(async () => button.click());
      await settle();
    };
    const ack = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (ack) await run(async () => ack.click());
    // The last Turn off is the route's; the first belongs to the address that may still be on.
    await press(/^Turn off$/);
    await press(/^Turn off$/);
    // RAISE rule 6: a failed action gets one sentence and one next step.
    // The failure keeps the fact that the address may still be on; only the next step becomes the button.
    assert.equal(container.querySelector('[role="alert"] > p')?.textContent, "Remote access couldn't turn off. It may still be on.");
    assert.ok([...container.querySelectorAll('[role="alert"] button')].some((button) => button.textContent === "Try again"));
  });
});

test("consent disclosure leaves preserve exact values (ISO times shown local) while keys are labels", () => {
  const values = ["my-host.example.net", "My_App", "runtime.attached", "2026-11-18T13:05:42.477Z", "<script>not markup</script>"];
  const markup = renderToStaticMarkup(createElement(ConsentDisclosures, { value: { metadataVisibleTo: values } }));
  const dom = new JSDOM(markup);
  try {
    const shown = values.map((v) => (v.startsWith("2026-") ? formatLocalTime(v, { language: "en-US", zone: 0 }) : v));
    assert.notEqual(shown[3], values[3], "an ISO time is not shown raw");
    assert.deepEqual([...dom.window.document.querySelectorAll("[data-consent-value]")].map(node => node.textContent), shown);
    assert.equal(dom.window.document.querySelector("dt")?.textContent, "Metadata visible to");
    assert.equal(dom.window.document.querySelector("script"), null, "verbatim text stays React-escaped");
  } finally { dom.window.close(); }
});

// ---------- 4. rendered output of real-shape fixtures ----------

// Route candidate disclosures, as gozar serves them (localhost.run candidate): a disclosure text, a cost
// summary and address conditions beside typed keys the owner must never read as labels.
const routeDisclosures = {
  address: {
    conditions: ["trial: uptime and URL lifetime are not guaranteed", "a new connection gets a new URL"],
    ports: null,
    scope: "random hostname under relay.example.com for one connection",
    stability: "ephemeral",
  },
  cost: { kind: "free", summary: "The free tier costs nothing and needs no signup." },
  disclosure: { links: [], revision: "disc-60cfdc367ce9-facts-83b757334442", text: "Start a public HTTPS trial through the relay." },
};

test("What this does renders plain sentences for a real action and a real route, never keys or revisions", () => {
  for (const [name, value] of [["action", trialConsentAction.consent.disclosures], ["route", routeDisclosures]] as const) {
    const html = renderToStaticMarkup(createElement(PlainDisclosure, { value }));
    const text = html.replace(/<[^>]+>/g, " ");
    assertClean(`${name} disclosure`, text);
    assert.doesNotMatch(text, /\b(Action|Digest|Kind|Revision|Ports|Stability)\b|gozar-runs|disc-/, text);
    assert.match(text, /\./);
  }
  assert.match(renderToStaticMarkup(createElement(PlainDisclosure, { value: routeDisclosures })), /A new connection gets a new URL\./);
});

test("the Tailscale setup card names the family, not the way", () => {
  const entry = (providerId: string, providerLabel: string) => ({
    providerId, providerLabel, draftId: null, usage: "durable", committed: false,
    setup: { operationId: `op-${providerId}`, actionId: "tailscale-setup", expectedConfigurationRevision: "r" },
  });
  const catalog = { providers: ["tailscale-funnel", "localhost-run"].map((id) => ({ providerId: id, ...libraryWayFacts(id) })) };
  const cards = setupCards([entry("tailscale-funnel", "Tailscale Funnel"), entry("localhost-run", "localhost.run trial")], (id) => serviceHeading(wayWordsById(catalog, id)));
  assert.deepEqual(cards.map((card) => card.providerLabel), ["Tailscale", "The temporary address"]);
});

test("copied details show a local time, never an ISO time", () => {
  const text = diagnosticsText({ code: "setup_required", message: "m", at: Date.parse("2026-11-18T13:05:42Z"), source: "load" } as never, "0.7.63", { language: "en-US", zone: 0 });
  assert.deepEqual(bannedIn(text.replace(/^Code: .*$/m, "")), []);
  assert.doesNotMatch(text, /\d{4}-\d{2}-\d{2}T/);
});

test("provider detection shows its checked time and stale state; subsequent catalog polls do not refresh", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const paths: string[] = [];
  const base = world({
    "/catalog": ok({ catalogRevision: "c1", observedAt: isoA, schemaVersion: 1, providers: [{
      ...provider("localhost-run", "Tunnel for reachability", "public"),
      detection: { checkedAt: isoA, fresh: false, refreshing: false },
    }] }),
  });
  await withScreen((url, body) => { paths.push(url); return base(url, body); }, async ({ container, act: run, settle }) => {
    assert.ok(container.textContent?.includes(`Checked at ${formatLocalTime(isoA, { language: "en-US", zone: 0 })}. Check again.`));
    assert.equal(paths.filter(path => path === "/catalog?refresh=true").length, 1);
    for (let n = 0; n < 3; n++) {
      await run(async () => t.mock.timers.tick(3000));
      await settle();
    }
    assert.ok(paths.includes("/catalog"));
    assert.equal(paths.filter(path => path === "/catalog?refresh=true").length, 1);
  });
});

test("a failed state has one plain sentence, one next step, and closed Details", () => {
  // RAISE rule 6: failures use one plain sentence, one next step and folded details.
  const error = toDisplayError(new ReachabilityFailure(publicError("provider_unavailable")), "action");
  const recovery = {
    request: (async () => ({ ok: false })) as never,
    onTryAgain: () => {},
    onTryAnotherWay: () => {},
    onRefresh: () => {},
  };
  const markup = renderToStaticMarkup(
    createElement(RecoveryContext.Provider, { value: recovery }, createElement(ErrorNotice, { error }))
  );
  const dom = new JSDOM(markup);
  try {
    const alert = dom.window.document.querySelector('[role="alert"]');
    assert.ok(alert);
    assert.equal(alert.querySelector(":scope > p")?.textContent, "Couldn't reach the service. It may be busy or down.");
    assert.equal(alert.querySelectorAll(":scope > p").length, 1);
    assert.deepEqual(
      [...alert.querySelectorAll("button")].filter((button) => !button.closest("details")).map((button) => button.textContent),
      ["Try again", "Copy details for support"]
    );
    assert.equal(alert.querySelector("details"), null);
    assert.doesNotMatch(alert.textContent ?? "", /Code: provider_unavailable/);
    assert.doesNotMatch(alert.className, /destructive|red-/);
  } finally {
    dom.window.close();
  }
});

test("the password-store messages read as plain sentences", async () => {
	const { ERROR_MESSAGES } = await import("./reachability-errors.ts");
	assert.equal(ERROR_MESSAGES.secret_backend_locked, "This computer’s password store is locked. Unlock it, then try again.");
	assert.equal(ERROR_MESSAGES.secret_backend_unavailable, "DataConnect couldn't reach this computer’s password store. Try again.");
	for (const message of Object.values(ERROR_MESSAGES)) { assert.ok(!/the this /i.test(message), message); }
});

test("an unknown value reads as its code alone, labelled, once", async () => {
  await withScreen(world(), async ({ container, settle }) => {
    await settle();
    const text = container.textContent ?? "";
    assert.match(text, /Connection: Code: https_tunnel/);
    assert.match(text, /Reach: The internet/);
    assert.doesNotMatch(text, /doesn't have a name/);
    assert.doesNotMatch(text, /Observed binding|Local confinement/);
  }, true);
});
test("provider availability reasons render through the ValueReading component", () => {
  const code = readFileSync(new URL("remote-access-setting.tsx", dir), "utf8");
  const source = ts.createSourceFile(
    "remote-access-setting.tsx",
    code,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  let found = false;
  function visit(node: ts.Node) {
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(source) === "ValueReading") {
      for (const attribute of node.attributes.properties) {
        if (!ts.isJsxAttribute(attribute) || attribute.name.getText(source) !== "value") continue;
        const initializer = attribute.initializer;
        if (
          initializer &&
          ts.isJsxExpression(initializer) &&
          initializer.expression?.getText(source) === "available.reason"
        ) {
          found = true;
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.ok(found, "the availability reason must be a real ValueReading JSX element");
});
