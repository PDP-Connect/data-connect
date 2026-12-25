// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Contract tests for the console's consent screen.
 *
 * Two kinds of guarantee live here:
 *
 *  1. STRUCTURAL — the page is gated, the components are the real shared ones,
 *     the CSS is token-only. These read the source text, the same idiom the
 *     retired design-preview tests used, because the console's test runner has
 *     no DOM.
 *
 *  2. CONTRACT — the console's `ConsentScreenModel` and the authorization
 *     server's `HostedMcpConsentChallengeModel` describe the same JSON. This
 *     is the one that would otherwise rot silently: a field the server renames
 *     would read as `undefined` here with no type error anywhere, because the
 *     two are joined by an HTTP boundary, not by an import.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { connectionAccountLabels } from "@pdpp/display";
import { withConsentStreamPresentation } from "./consent-stream-presentation.ts";
import { buildConsentDemoModel } from "./consent-screen-demo.ts";
import { clientPublishedLinks, plainCopy, plainCopyKeepingName } from "./consent-screen-model.ts";

const COMPONENT_DIR = fileURLToPath(new URL(".", import.meta.url));
const APP_DIR = fileURLToPath(new URL("../../app/", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));

// The screen is the review, the picker and what both draw: each guarantee holds across the three.
const CLIENT_SOURCE = ["consent-screen-client.tsx", "consent-picker.tsx", "consent-screen-parts.tsx"]
  .map(file => readFileSync(join(COMPONENT_DIR, file), "utf8")).join("\n");
const CSS_SOURCE = readFileSync(join(COMPONENT_DIR, "consent-screen.module.css"), "utf8");
const MODEL_SOURCE = readFileSync(join(COMPONENT_DIR, "consent-screen-model.ts"), "utf8");
const PAGE_SOURCE = readFileSync(join(APP_DIR, "consent", "page.tsx"), "utf8");
const ACTIONS_SOURCE = readFileSync(join(APP_DIR, "consent", "actions.ts"), "utf8");
const LOAD_CHALLENGE_SOURCE = readFileSync(join(APP_DIR, "consent", "load-challenge.ts"), "utf8");
const FORM_ACTIONS_SOURCE = readFileSync(join(APP_DIR, "consent", "form-actions.ts"), "utf8");
const TECHNICAL_ROUTE_SOURCE = readFileSync(join(APP_DIR, "consent", "technical", "route.ts"), "utf8");
const NOT_FOUND_SOURCE = readFileSync(join(APP_DIR, "consent", "not-found.tsx"), "utf8");
const ERROR_SOURCE = readFileSync(join(APP_DIR, "consent", "error.tsx"), "utf8");
const DEMO_SOURCE = readFileSync(join(COMPONENT_DIR, "consent-screen-demo.ts"), "utf8");
const AS_HELPERS_SOURCE = readFileSync(
  join(REPO_ROOT, "reference-implementation", "server", "routes", "as-consent-ui-helpers.ts"),
  "utf8"
);

test("a repeated source name is stripped from the account label", () => {
  for (const [serviceName, displayName, expected] of [
    ["Amazon", "Amazon - practice@example.test", "practice@example.test"],
    ["Apple Contacts", "Apple Contacts - practice@example.test", "practice@example.test"],
    ["ChatGPT", "practice@example.test", "practice@example.test"],
    ["H-E-B", "HEB - practice", "practice"],
  ] as const) {
    assert.equal(connectionAccountLabels([{ id: "cin_fixture1234", service: serviceName, serviceName, displayName }]).get("cin_fixture1234"), expected);
  }
});

test("trust explanation is visible with no extra press", () => {
  assert.match(CLIENT_SOURCE, /\{identity\.warning\}/);
  assert.doesNotMatch(CLIENT_SOURCE, /What does this mean/);
});

test("client metadata line has both, one, and no published links", () => {
  assert.deepEqual(clientPublishedLinks([
    { href: "https://client.example/privacy", label: "Privacy policy" },
    { href: "https://client.example/terms", label: "Terms of service" },
  ]), [
    { href: "https://client.example/privacy", label: "Privacy policy" },
    { href: "https://client.example/terms", label: "Terms" },
  ]);
  assert.deepEqual(clientPublishedLinks([{ href: "https://client.example/privacy", label: "Privacy policy" }]), [
    { href: "https://client.example/privacy", label: "Privacy policy" },
  ]);
  assert.deepEqual(clientPublishedLinks([]), []);
  assert.doesNotMatch(CLIENT_SOURCE, /No privacy policy or terms published\./);
});

// ─── Owner gating ───────────────────────────────────────────────────────────

test("the consent page calls the real DAL owner-session gate", () => {
  assert.match(PAGE_SOURCE, /await verifyDashboardSession\(/, "must actually call the gate, not just import it");
  assert.match(
    PAGE_SOURCE,
    /from ["']@\/app\/\(console\)\/lib\/verify-session\.ts["']/,
    "must import the console's real verify-session module, not a reimplementation"
  );
});

test("an unauthenticated visitor returns to the SAME challenge after login", () => {
  // The whole point of the returnTo: a login round trip that lands on the
  // dashboard strands the client's authorize request forever.
  assert.match(
    PAGE_SOURCE,
    /verifyDashboardSession\(\s*challenge\s*\?\s*`\/consent\?challenge=\$\{encodeURIComponent\(challenge\)\}`/,
    "the session gate must be given a returnTo carrying the challenge id"
  );
});

test("both server actions re-verify the owner session themselves", () => {
  // A Server Action is independently reachable — it does not inherit the
  // page's gate. This is the CVE-2025-29927 class the DAL pattern exists for.
  assert.match(ACTIONS_SOURCE, /await verifyDashboardSession\(\)/, "the shared POST helper must verify the session");
  // The plain-form actions are reachable on their own too, and ask for the same session before they read anything.
  assert.equal((FORM_ACTIONS_SOURCE.match(/await verifyDashboardSession\(/g) ?? []).length, 2, "both form actions must verify the session");
});

test("technical details read in place take the same session check as the page, and are never cached", () => {
  assert.match(TECHNICAL_ROUTE_SOURCE, /await verifyDashboardSession\([\s\S]*await loadChallenge\(challenge\)/, "the session is checked before the request is read");
  assert.match(TECHNICAL_ROUTE_SOURCE, /export const dynamic = "force-dynamic"/);
  assert.match(TECHNICAL_ROUTE_SOURCE, /"cache-control": "no-store"/);
});

test("the consent page and its actions are server-only, never cached", () => {
  assert.match(PAGE_SOURCE, /export const dynamic = "force-dynamic"/, "a single-use challenge must not be cached");
  assert.match(PAGE_SOURCE, /robots:\s*\{[^}]*index:\s*false/, "a consent decision must never be indexed");
  assert.match(ACTIONS_SOURCE, /^"use server";$/m, "actions module must be a Server Actions module");
  // The form helpers are not Server Actions of their own: only the page's bound closures are entry points, so the
  // challenge always comes from the page and never from a caller.
  assert.doesNotMatch(FORM_ACTIONS_SOURCE, /^"use server";$/m, "form helpers must not be addressable Server Actions");
  for (const source of [LOAD_CHALLENGE_SOURCE, ACTIONS_SOURCE]) {
    assert.match(source, /cache:\s*"no-store"/, "every challenge fetch must bypass the cache");
  }
});

test("demo screens are development-only and route failures have plain states", () => {
  // Consent brief: screenshots use fixtures in development; production ignores demo query values.
  assert.match(PAGE_SOURCE, /resolveConsentDemoState\(params\.demo, process\.env\.NODE_ENV\)/);
  assert.match(DEMO_SOURCE, /environment === "production"/);
  assert.match(DEMO_SOURCE, /"many"/);
  assert.match(PAGE_SOURCE, /demo === "expired"/);
  assert.match(PAGE_SOURCE, /demo === "error"/);
  assert.match(NOT_FOUND_SOURCE, /<ConsentUnavailable kind="expired" \/>/);
  assert.match(ERROR_SOURCE, /<ConsentUnavailable kind="error" onRetry=\{reset\} \/>/);
});

// ─── The approval artifact (AS-conformance #15) ────────────────────────────

test("the decision digest is computed by the console, from the reference implementation's own function", () => {
  // The digest binds what THIS SURFACE DISPLAYED. Computed server-side by the
  // AS it would bind nothing, because the AS would only be comparing its own
  // arithmetic against itself. Importing the shared function (rather than
  // reimplementing SHA-256 over a hand-rolled canonical form) is what keeps
  // the two sides byte-identical.
  assert.match(
    ACTIONS_SOURCE,
    /import \{ computeHostedMcpDecisionDigest \} from "pdpp-reference-implementation\/hosted-mcp-decision-digest"/,
    "must use the reference implementation's digest function, not a second implementation"
  );
  assert.match(ACTIONS_SOURCE, /decision_digest: decisionDigest/, "the computed digest must be sent");
  assert.doesNotMatch(ACTIONS_SOURCE, /createHash|sha256/i, "must not hand-roll the digest");
});

test("the review digest is echoed unchanged, never recomputed by the console", () => {
  // The review digest is the AS's statement about the eligibility snapshot.
  // A console that recomputed it could only ever agree with itself, defeating
  // the stale-review check.
  assert.match(ACTIONS_SOURCE, /review_digest: decision\.reviewDigest/);
  assert.match(CLIENT_SOURCE, /reviewDigest: model\.reviewDigest/, "the screen echoes the model's digest verbatim");
});

test("the digest covers the client identity the screen displayed", () => {
  assert.match(ACTIONS_SOURCE, /clientId,/, "the digest must bind the client");
  assert.match(PAGE_SOURCE, /const clientId = model\.client\.id/, "the client id comes from the challenge model");
});

// ─── Zero drift: the real shared component system ──────────────────────────

test("the consent screen uses the real @pdpp/brand-react component modules", () => {
  assert.match(CLIENT_SOURCE, /from ["']@pdpp\/brand-react["']/);
  for (const component of ["IcInput", "Monogram", "BrandMark"]) {
    assert.ok(new RegExp(`\\b${component}\\b`).test(CLIENT_SOURCE), `must use the real ${component}`);
  }
  // Consent brief: the decision page stays calm and keeps the purpose under a disclosure.
  // A saved review links to its technical page. The picker links to its own, and carries none of that text inline.
  assert.match(CLIENT_SOURCE, /technical=\{review\.technicalHref\}/);
  assert.match(CLIENT_SOURCE, /technicalFold=\{review\.technical\}/);
  // The picker reads the text when it is opened; it draws it from its own model only where there is nowhere to read it.
  assert.match(CLIENT_SOURCE, /!source \? <TechnicalRequest value=\{model\} \/>/);
  assert.match(PAGE_SOURCE, /technicalSource=\{`\/consent\/technical\?challenge=/);
});

test("the consent screen draws no theme toggle of its own", () => {
  // Lead review of the consent pictures: the unlabelled theme icon goes. The
  // root ThemeProvider (app/layout.tsx) applies the theme chosen in the
  // console's own top-bar toggle, or the system's, so this page still matches.
  assert.doesNotMatch(CLIENT_SOURCE, /ThemeToggle/);
  const layout = readFileSync(join(APP_DIR, "layout.tsx"), "utf8");
  assert.match(layout, /<ThemeProvider[\s>]/, "the root layout must still apply the console theme");
});

test("the page reads demo state only through the production-gated resolver", () => {
  // Consent brief: dev-only demo state; production ignores it. Every demo
  // branch keys on this one call, which returns null in production.
  assert.match(PAGE_SOURCE, /const demo = resolveConsentDemoState\(params\.demo, process\.env\.NODE_ENV\);/);
  assert.equal((PAGE_SOURCE.match(/params\.demo/g) ?? []).length, 1, "no other read of the demo query");
});

test("connector marks use shared display resolution and explicit connector provenance", () => {
  assert.match(CLIENT_SOURCE, /import \{ ConnectorMark \} from "@\/app\/\(console\)\/components\/connector-mark\.tsx"/);
  // A source with no icon gets the console's letter tile from its name, as the server page draws it.
  assert.match(CLIENT_SOURCE, /<ConnectorMark sourceId=\{source\.connectorId \?\? ""\} icon=\{source\.icon\} name=\{source\.name\} \/>/);
  assert.doesNotMatch(CLIENT_SOURCE, /connectorId=\{source\.id\}/, "Core source identity is not connector identity");
  assert.doesNotMatch(CLIENT_SOURCE, /readFileSync|\.svg["']/, "must not read icon assets from disk");
  assert.equal(existsSync(join(COMPONENT_DIR, "icons")), false, "no page-local icon directory may exist");
});

test("no hosted-ui-* class strings appear anywhere in the consent screen source", () => {
  for (const [name, source] of [
    ["client component", CLIENT_SOURCE],
    ["layout CSS", CSS_SOURCE],
    ["page", PAGE_SOURCE],
  ] as const) {
    assert.doesNotMatch(source, /hosted-ui-/, `${name} must not reference the retired hosted-ui.ts vocabulary`);
  }
});

test("layout CSS defines no hardcoded color literals — every color is a var(--token) reference", () => {
  const colorProperty = /(?:^|;|\{)\s*(?:background|color|border(?:-\w+)?)\s*:\s*([^;]+);/gm;
  const offenders: string[] = [];
  let match: RegExpExecArray | null = colorProperty.exec(CSS_SOURCE);
  while (match) {
    const value = (match[1] ?? "").trim();
    if (/#[0-9a-fA-F]{3,8}\b/.test(value) || /\b(?:rgb|rgba|hsl|hsla)\(/.test(value)) {
      offenders.push(value);
    }
    for (const literal of value.match(/oklch\([^)]*\)/g) ?? []) {
      if (!/var\(--/.test(value)) {
        offenders.push(literal);
      }
    }
    match = colorProperty.exec(CSS_SOURCE);
  }
  assert.deepEqual(offenders, [], "every color must reference a design token");
});

test("a standalone approval page centres its task column; the in-console review does not", () => {
  assert.match(
    CSS_SOURCE,
    /\.page:not\(\[data-review\]\) \{\s*max-width: calc\(var\(--page-width-task\) \+ 2 \* var\(--page-margin, var\(--scale-16\)\)\);/,
  );
  assert.match(CLIENT_SOURCE, /data-review=\{review\.technicalHref \? "" : undefined\}/);
});

test("address proof adds the self-declared-name explanation without a badge", () => {
  assert.match(CLIENT_SOURCE, /client.trust === "domain"/);
  assert.ok(!CLIENT_SOURCE.includes(">Verified<"));
  assert.doesNotMatch(CLIENT_SOURCE, /The name is what the app calls itself/);
});

test("client metadata links render only when the challenge model supplies them", () => {
  assert.match(
    CLIENT_SOURCE,
    /policyLinks\.length > 0/,
    "an absent policy_uri/tos_uri pair must omit the secondary row"
  );
  assert.match(
    CLIENT_SOURCE,
    /policyLinks\.map\(\(link\) =>[\s\S]*?href=\{link\.href\}[\s\S]*?target="_blank"/,
    "each present resolved metadata link must remain a direct, new-tab link"
  );
  assert.match(
    CLIENT_SOURCE,
    /rel="noopener noreferrer nofollow"/,
    "new-tab metadata links must not retain an opener"
  );
});

test("field panels expose bulk selection while preserving required fields", () => {
  assert.match(CLIENT_SOURCE, /Select all/);
  assert.match(CLIENT_SOURCE, /Select none/);
  assert.match(CLIENT_SOURCE, /selectAll \|\| field\.required/);
  assert.match(CLIENT_SOURCE, /disabled=\{field\.required\}/);
});

test("declared field titles label controls without showing raw field names", () => {
  // Consent brief: use plain words and keep raw identifiers off the screen.
  assert.match(CLIENT_SOURCE, /field\.label \|\| humanFieldName\(field\.name\)/);
  assert.doesNotMatch(CLIENT_SOURCE, /className=\{styles\.fieldRaw\}>\{field\.name\}<\/span>/);
});

// ─── The client/server model contract ──────────────────────────────────────

/** Field names declared on an interface block, by interface name. */
function declaredFields(source: string, interfaceName: string): string[] {
  const start = source.indexOf(`interface ${interfaceName} {`);
  assert.notEqual(start, -1, `interface ${interfaceName} must exist`);
  let depth = 0;
  let end = start;
  for (let i = source.indexOf("{", start); i < source.length; i += 1) {
    if (source[i] === "{") { depth += 1; }
    if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  const body = source.slice(start, end);
  // Top-level `readonly name:` / `name:` declarations, ignoring nested blocks
  // by requiring the declaration to sit at the interface's own indent.
  return [...body.matchAll(/^\s{2}(?:readonly\s+)?([A-Za-z_][\w]*)[?]?:/gm)].map((m) => m[1] as string).sort();
}

test("the console's ConsentScreenModel matches the AS's HostedMcpConsentChallengeModel field-for-field", () => {
  // The two are joined by an HTTP boundary, so nothing else would catch a
  // rename: the console would simply read `undefined` and render a blank.
  const consoleFields = declaredFields(MODEL_SOURCE, "ConsentScreenModel");
  const serverFields = declaredFields(AS_HELPERS_SOURCE, "HostedMcpConsentChallengeModel");
  assert.ok(serverFields.length >= 8, "vacuity guard: the server model must actually declare fields");
  assert.deepEqual(
    consoleFields,
    serverFields,
    "the console model and the AS challenge model must declare the same top-level fields"
  );
});

test("every field the consent screen reads off a stream exists on the AS model", () => {
  // Catches the narrower rot the field-set test above cannot: a stream field
  // the screen reads that the server never sends.
  const streamFields = declaredFields(MODEL_SOURCE, "ConsentStreamModel");
  for (const field of ["fields", "fieldsTotal", "id", "label", "name", "selected", "selectionValue", "sentence", "timePhrase"]) {
    assert.ok(streamFields.includes(field), `ConsentStreamModel must declare ${field}`);
    assert.ok(
      new RegExp(`readonly ${field}[?]?:`).test(AS_HELPERS_SOURCE),
      `the AS challenge model must declare stream field ${field}`
    );
  }
});

// ─── Consent is an affirmative act ─────────────────────────────────────────

test("the screen takes its initial selection from the server, never defaulting anything on itself", () => {
  // The picker pre-selects nothing. Whether that stays true is a SERVER
  // policy; this asserts the console does not invent a default of its own.
  assert.match(
    CLIENT_SOURCE,
    /streamState\[stream\.name\] = stream\.selected;/,
    "initial selection must come from the model's own `selected` flag"
  );
  assert.doesNotMatch(CLIENT_SOURCE, /=\s*true;?\s*\/\/ default/i, "no client-side default-on");
});

test("a source with no chosen streams is not submitted as a grant", () => {
  // Submitting a checked-but-empty source would make the AS reject the whole
  // approval for an empty stream set — a confusing failure for a decision the
  // owner expressed perfectly clearly.
  assert.match(CLIENT_SOURCE, /return streams\.length \? \[\{ source, streams \}\] : \[\]/);
});

test("the owner's refusal is a first-class action beside Allow", () => {
  // Consent brief: the two equal actions are Allow and Don't allow.
  assert.match(CLIENT_SOURCE, /rejectAction\(\)/, "Don't allow must call the reject action");
  assert.match(CLIENT_SOURCE, /\{approvalLabels\.deny\}/);
  assert.match(CLIENT_SOURCE, /<Button tone="outlined" size="large" [^>]*disabled=\{busy\} onClick=\{\(\) => submit\("reject"\)\}/, "Don't allow renders as a real secondary action, not a link");
});

test("a completed decision navigates to the client and leaves no back-button replay", () => {
  assert.match(
    CLIENT_SOURCE,
    /window\.location\.replace\(result\.redirectUrl\)/,
    "must replace, so Back cannot re-present a consumed challenge"
  );
});

test("a failed submission tells the owner nothing was shared", () => {
  assert.match(CLIENT_SOURCE, /setSubmitError/, "failures must surface to the owner");
  assert.match(CLIENT_SOURCE, /role="alert"/, "the failure must be announced, not just drawn");
  assert.match(ACTIONS_SOURCE, /Nothing was shared/, "the fallback message must state the outcome");
  assert.match(ACTIONS_SOURCE, /error_description/);
  assert.match(ACTIONS_SOURCE, /detail\?\.error/);
  assert.match(ACTIONS_SOURCE, /ok: false/);
  assert.doesNotMatch(ACTIONS_SOURCE, /throw new Error\(\s*detail\?\.error_description/);
});

// ─── The retired preview is gone ───────────────────────────────────────────

test("the design-consent-preview route no longer exists — the real page is the design", () => {
  assert.equal(
    existsSync(join(APP_DIR, "design-consent-preview")),
    false,
    "the mock preview must be deleted; /consent is the only consent surface"
  );
});

// ─── The data time range reaches the wire ──────────────────────────────────
//
// The defect these lock: the date controls held state and the submission
// dropped it, so an owner who narrowed a stream to 2025 got a grant covering
// every year. The controls were live and the wire was not.

test("the owner's per-stream date range is submitted, not just collected", () => {
  assert.match(CLIENT_SOURCE, /streamRanges,/, "buildDecision must return the ranges it tracked");
  assert.match(
    ACTIONS_SOURCE,
    /stream_range: decision\.streamRanges/,
    "the accept request must carry the ranges to the AS"
  );
});

test("streams without a declared time field explain the missing date range", () => {
  // Consent brief: use “kinds of records” in place of technical record-group terms.
  assert.match(CLIENT_SOURCE, /No date range for this type of data\./);
  assert.match(CLIENT_SOURCE, /stream\.timePhrase \?/);
});

test("a range on a stream the owner unchecked is not submitted", () => {
  // A leftover date on a deselected stream is noise, not a narrowing.
  assert.match(
    CLIENT_SOURCE,
    /const chosenStreamIds = new Set\(sources\.flatMap\(\(source\) => source\.streamIds\)\)/,
    "ranges must be filtered to streams that survived selection"
  );
  assert.match(CLIENT_SOURCE, /if \(!chosenStreamIds\.has\(streamId\)\)/);
});

test("an empty range is omitted rather than sent as a bound", () => {
  // Sending `{}` would ask the server to record "no bound" as if the owner had
  // chosen one.
  assert.match(CLIENT_SOURCE, /if \(entry\.since \|\| entry\.until\)/);
});

test("the data range and the grant expiry stay separate fields", () => {
  // spec-core.md:889 — grant validity, data temporal scope, and access pattern
  // are three concepts that MUST NOT be conflated. One "date" field would
  // conflate the first two.
  assert.match(ACTIONS_SOURCE, /grant_expiry: decision\.grantExpiry/);
  assert.match(ACTIONS_SOURCE, /stream_range: decision\.streamRanges/);
  assert.match(
    MODEL_SOURCE,
    /readonly streamRanges: Readonly<Record<string, \{ since\?: string; until\?: string \}>>/,
    "the decision model must declare the range separately from grantExpiry"
  );
});

test("the data range is folded into the approval artifact digest", () => {
  const digestCall = ACTIONS_SOURCE.slice(
    ACTIONS_SOURCE.indexOf("computeHostedMcpDecisionDigest({"),
    ACTIONS_SOURCE.indexOf("return postChallenge")
  );
  assert.ok(digestCall.length > 0, "vacuity guard: the digest call must be found");
  assert.match(digestCall, /streamRanges|timeRange/, "the digest must cover the data range");
});

test("the owner's selected fields are submitted through the declaration-checked narrowing path", () => {
  assert.match(CLIENT_SOURCE, /initialFieldSelection/, "every manifest field starts selected");
  assert.match(CLIENT_SOURCE, /Always included/, "required fields explain their locked selection");
  assert.match(CLIENT_SOURCE, /streamFields\[stream\.id\]/, "the decision must keep fields keyed by stable stream id");
  assert.match(ACTIONS_SOURCE, /stream_fields: decision\.streamFields/, "the accept request must carry field selections");
  assert.match(
    AS_HELPERS_SOURCE,
    /readonly fields: ReadonlyArray<\{\s*readonly description\?: string;\s*readonly label\?: string;\s*readonly name: string;\s*readonly required: boolean;?\s*\}>/,
    "the AS model must publish the declaration-backed field list"
  );
});

test("field narrowing is folded into the approval artifact digest", () => {
  const digestCall = ACTIONS_SOURCE.slice(
    ACTIONS_SOURCE.indexOf("computeHostedMcpDecisionDigest({"),
    ACTIONS_SOURCE.indexOf("return postChallenge")
  );
  assert.ok(digestCall.length > 0, "vacuity guard: the digest call must be found");
  assert.match(digestCall, /streamFields|fields/, "the digest must cover selected fields");
});

test("source disclosures use a separate button with explicit aria wiring", () => {
  assert.doesNotMatch(CLIENT_SOURCE, /defaultOpen/, "details has no defaultOpen attribute; React warns and forwards it to the DOM");
  assert.match(CLIENT_SOURCE, /aria-expanded=\{expanded\} aria-controls=/, "each account exposes its disclosure state and controlled panel");
});

test("the plain-words pass keeps an app's own name, even when it holds a word it rewrites", () => {
  const name = "Walk test client (synthetic)";
  const sentence = `${name} did not say how long it keeps the data it receives. This server requires that it delete the data within 90 days.`;
  assert.equal(
    plainCopyKeepingName(sentence, name),
    sentence,
    "the name stays whole",
  );
  assert.equal(plainCopy("Walk test client did not say"), "Walk test app did not say", "without the name guard the word is rewritten");
  assert.equal(plainCopyKeepingName("The client may keep it.", name), "The app may keep it.", "other uses of the words are still rewritten");
});

test("only an exact declaration folds a consent kind without changing its opaque selection", () => {
  const base = buildConsentDemoModel("normal");
  const source = base.sources[0]!;
  const sample = source.streams[0]!;
  const claude = JSON.parse(readFileSync(join(REPO_ROOT, "reference-implementation/test/fixtures/shipped-manifests/connectors/claude_code/manifest.json"), "utf8"));
  const input = { ...base, sources: [{ ...source, connectorId: claude.source.id, streams: [
    { ...sample, name: "file_history", label: "File history fallback", selectionValue: "opaque-history" },
    { ...sample, name: "usage", label: "Usage fallback", selectionValue: "opaque-usage" },
  ] }] };
  const [history, usage] = withConsentStreamPresentation(input, [claude]).sources[0]!.streams;
  assert.equal(history?.inventoryOnly, true);
  assert.equal(history?.label, "File history fallback");
  assert.equal(usage?.inventoryOnly, undefined);
  assert.equal(usage?.label, "Usage fallback");
  assert.deepEqual([history?.selectionValue, usage?.selectionValue], ["opaque-history", "opaque-usage"]);
  assert.deepEqual(withConsentStreamPresentation(input, []).sources, input.sources);
  assert.deepEqual(withConsentStreamPresentation(input, [claude, claude]).sources, input.sources);
});
