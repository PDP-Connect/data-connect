// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// biome-ignore-all lint/performance/useTopLevelRegex: render assertions intentionally keep regexes next to the semantic assertion.

/**
 * Hosted MCP picker — render-layer regression lock-in.
 *
 * The hosted MCP picker UX (collapsed-by-default sources, bulk affordances,
 * nothing-preselected, no owner-visible URL/placeholder labels, orphaned-stream
 * rejection) was classified by the console functional-gap audit
 * (`tmp/workstreams/ri-console-functional-gap-audit-v1-report.md`, Gap 4) as
 * "Mostly FIXED — already at SLVP", with the explicit residual that **no
 * regression test pins the fixes at the render layer**. The existing coverage
 * proves the behavior through a live `/oauth/authorize` server round-trip
 * (`hosted-mcp-oauth.test.js`); a refactor of the pure HTML builder could
 * regress the UX without a live server in the loop.
 *
 * This suite locks the picker UX directly against the pure render helpers in
 * `server/routes/as-consent-ui-helpers.ts` — `renderHostedMcpSourceSelection`
 * and `listHostedMcpPickerRows` — with no DB and no HTTP. Production
 * primitives (`escapeHtml`, the selection encoders, `hostedMcpSourceKey`,
 * `canonicalConnectorKey`) are wired in exactly as `server/index.js` injects
 * them; only the async store reads and the presentational document wrappers
 * are faked. Assertions target stable semantic hooks (`data-hosted-mcp-*`,
 * `<details>`/`open`, `data-source-selected`) and owner-facing copy rather
 * than brittle whitespace.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";
import { approvalCopies, approvalBarPinned, approvalDurationChoiceLabels, approvalLabels, approvalSourceMatches, approvalSourceWords, approvalTypeCount, HOSTED_SINGLE_USE_TTL_MS, isApprovalOfferedKind, unverifiedAppWarning } from "@pdpp/display";

import { redactSpineEventForPublic } from "../operations/ref-spine-events-page/index.ts";
import { grantExpiryDateBounds } from "../server/hosted-mcp-grant-expiry.ts";
import { canonicalConnectorKey } from "../server/connector-key.ts";
import {
  encodeHostedMcpSelection,
  encodeHostedMcpStreamSelection,
  hostedMcpSourceKey,
} from "../server/hosted-mcp-selection.ts";
import {
  HOSTED_UI_CSS,
  escapeHtml,
  renderActionRow,
  renderHostedDocument,
  renderKeyValueList,
  renderPageIntro,
  renderResultState,
  renderSurface,
} from "../server/hosted-ui.ts";
import { scopeFor } from "./helpers/scope-for.ts";
import {
  ActiveBindingLookupError,
  buildConsentClientDisplay,
  type ConsentPickerBinding,
  type ConsentPickerCapabilities,
  type ConsentUiRenderer,
  createConsentSourceNameLookup,
  HOSTED_MCP_PICKER_PURPOSE_CODE,
  HOSTED_MCP_PICKER_PURPOSE_DESCRIPTION,
  listHostedMcpPickerRows,
  resolveHostedMcpPickerSnapshot,
  computeHostedMcpPickerReviewDigest,
  resolvePendingSourceNames,
  renderHostedMcpSourceSelection,
  renderPurposeLines,
  renderPendingGrantConsentHtml,
} from "../server/routes/as-consent-ui-helpers.ts";

// ── Presentational renderer (pass-through) ───────────────────────────────────
// The real document/surface wrappers only add brand chrome around the picker
// body. We keep them as faithful pass-throughs so the inner picker markup —
// the thing every assertion below inspects — is preserved verbatim. Using the
// real `escapeHtml` keeps label-suppression assertions honest.
const ui: ConsentUiRenderer = {
  escapeHtml,
  renderActionRow: (actions) => actions.map((a) => `<button>${escapeHtml(a.label)}</button>`).join("\n"),
  renderHostedDocument: ({ body }) => `<!doctype html><html><body>${body}</body></html>`,
  renderKeyValueList,
  renderPageIntro: ({ title }) => `<h1>${escapeHtml(title)}</h1>`,
  renderResultState: ({ title, body }) => `<div>${escapeHtml(title)}${escapeHtml(body)}</div>`,
  renderSurface: ({ children }) => `<section>${children}</section>`,
};

// ── Fixture connector set ────────────────────────────────────────────────────
// Two registered connectors with URL-shaped ids (the first-party reference
// connectors are `https://registry.pdpp.dev/connectors/<name>`), plus one
// internal connector that the picker MUST skip. Bindings carry deliberately
// adversarial display names to exercise the redundant/placeholder/URL label
// suppression path (`ownerFacingConnectionName`).

const SPOTIFY_ID = "https://registry.pdpp.dev/connectors/spotify";
const GITHUB_ID = "https://registry.pdpp.dev/connectors/github";
const INTERNAL_ID = "pdpp-internal-audit";

interface FixtureManifest {
  display_name: string;
  source_declaration?: { source: { id: string; kind: string } };
  streams: Array<{ name: string; description: string | null }>;
}

const MANIFESTS: Record<string, FixtureManifest> = {
  [SPOTIFY_ID]: {
    display_name: "Spotify",
    source_declaration: { source: { id: SPOTIFY_ID, kind: "connector" } },
    streams: [
      { description: "Tracks you saved", name: "saved_tracks" },
      { description: null, name: "top_artists" },
    ],
  },
  [GITHUB_ID]: {
    display_name: "GitHub",
    source_declaration: { source: { id: GITHUB_ID, kind: "connector" } },
    streams: [
      { description: "Repos you own", name: "repositories" },
      { description: "Repos you starred", name: "starred_repos" },
      { description: null, name: "issues" },
    ],
  },
};

interface FixtureBinding extends ConsentPickerBinding {
  _display: string;
  connectorInstanceId: string;
}

// Bindings keyed by connector id. The display names here are the suppression
// adversaries: a registry URL, a `cin_*` placeholder, and a label that simply
// echoes the connector label. None may surface as an owner-visible connection
// name. Spotify gets one binding with a genuinely useful, distinct name that
// MUST survive.
const BINDINGS: Record<string, FixtureBinding[]> = {
  [SPOTIFY_ID]: [{ _display: "Personal listening", connectorInstanceId: "cin_spotify_1" }],
  [GITHUB_ID]: [
    { _display: "https://registry.pdpp.dev/connectors/github", connectorInstanceId: "cin_github_url" },
    { _display: "cin_github_placeholder", connectorInstanceId: "cin_github_placeholder" },
    { _display: "GitHub", connectorInstanceId: "cin_github_echo" },
  ],
};

// Default fixture: every manifest-declared stream actually holds data for
// every connection, so the pre-existing render assertions (written before
// the picker distinguished "grantable" from "held") keep passing unchanged.
// Tests that exercise the honesty fix override this per-case.
// No count is known to be zero unless a test says so: an unread count is not a zero.
function defaultListKnownEmptyStreams(): Promise<string[]> {
  return Promise.resolve([]);
}

function makeCaps(overrides: Partial<ConsentPickerCapabilities> = {}): ConsentPickerCapabilities {
  return {
    canonicalConnectorKey,
    encodeHostedMcpSelection,
    encodeHostedMcpStreamSelection,
    getConnectorManifest: async (connectorId: string) => MANIFESTS[connectorId] ?? null,
    hostedMcpSourceKey,
    isInternalConnectorId: (connectorId: string) => connectorId === INTERNAL_ID,
    listActiveBindingsForGrant: async ({ connectorId }: { connectorId: string }) => BINDINGS[connectorId] ?? [],
    listRegisteredConnectorIds: async () => [SPOTIFY_ID, GITHUB_ID, INTERNAL_ID],
    listKnownEmptyStreams: defaultListKnownEmptyStreams,
    projectBindingForWire: (conn) => ({
      connection_id: conn.connectorInstanceId ?? null,
      // biome-ignore lint/suspicious/noUnnecessaryConditions: the runtime fixture intentionally maps absent display names to null.
      display_name: (conn as FixtureBinding)._display ?? null,
    }),
    ...overrides,
  };
}

const AUTHORIZE_QUERY = {
  client_id: "client_demo",
  code_challenge: "a".repeat(43),
  code_challenge_method: "S256",
  redirect_uri: "https://client.example/callback",
  response_type: "code",
  scope: "mcp",
  state: "render-test",
};

function mustExist<T>(value: T | null | undefined, description: string): T {
  assert.ok(value, description);
  return value;
}

// biome-ignore lint/suspicious/useAwait: preserve the async helper contract used by the async render tests.
async function renderPicker(
  caps: ConsentPickerCapabilities = makeCaps(),
  opts: Parameters<typeof renderHostedMcpSourceSelection>[6] = {}
): Promise<string> {
  return renderHostedMcpSourceSelection("owner_local", AUTHORIZE_QUERY, "csrf-token", "PDPP", caps, ui, {
    registeredRedirectUris: [AUTHORIZE_QUERY.redirect_uri],
    ...opts,
  });
}

test("picker snapshot binds the exact offered detail and its chosen language, omitting empty and unshown rows", async () => {
  const account = { _display: "Example account", connectorInstanceId: "cin_detail" };
  const connector = "https://example.test/source/notes";
  const capsFor = (detail?: unknown) => makeCaps({
    getConnectorManifest: () => Promise.resolve({
      display_name: "Example source",
      source_declaration: {
        display: { default_language: "en" },
        source: { id: connector, kind: "connector" },
        streams: [{ name: "saved_tracks", display: detail === undefined ? {} : { detail } }],
      },
      streams: [
        { name: "saved_tracks", description: "Engineering only" },
        { name: "top_artists", display: { detail: "  " } },
      ],
    }),
    listActiveBindingsForGrant: () => Promise.resolve([account]),
    listRegisteredConnectorIds: () => Promise.resolve([connector]),
  });
  const caps = capsFor({ en: " A shown line. ", fr: "Une ligne affichée." });
  const french = await resolveHostedMcpPickerSnapshot(caps, scopeFor("owner_local"), null, "fr");
  const english = await resolveHostedMcpPickerSnapshot(caps, scopeFor("owner_local"), null, "en");
  const exactId = `sources[${hostedMcpSourceKey({ connectorId: connector, connectionId: "cin_detail" })}].streams[saved_tracks].display.detail`;
  assert.deepEqual(french.displayValues, [{ id: exactId, language: "fr", value: "Une ligne affichée." }]);
  assert.deepEqual(english.displayValues, [{ id: exactId, language: "en", value: "A shown line." }]);
  assert.notEqual(english.digest, french.digest);
  const sameText = capsFor({ en: "Same line", fr: "Same line" });
  assert.notEqual(
    (await resolveHostedMcpPickerSnapshot(sameText, scopeFor("owner_local"), null, "en")).digest,
    (await resolveHostedMcpPickerSnapshot(sameText, scopeFor("owner_local"), null, "fr")).digest,
  );
  const rendered = await renderHostedMcpSourceSelection(
    "owner_local", { ...AUTHORIZE_QUERY, ui_locales: "fr" }, "csrf-token", "PDPP", caps, ui,
  );
  assert.match(rendered, /data-approval-stream-description[^>]*>Une ligne affichée\./u);
  assert.ok(rendered.includes(`name="review_digest" value="${french.digest}"`));
  const none = await resolveHostedMcpPickerSnapshot(capsFor(), scopeFor("owner_local"), null);
  const blank = await resolveHostedMcpPickerSnapshot(capsFor(" "), scopeFor("owner_local"), null);
  assert.deepEqual(none.displayValues, []);
  assert.equal(none.digest, blank.digest);
});

test("hosted issuance digest keeps its old bytes without detail and covers shown detail when present", () => {
  const terms = { authorizationDetails: [{ streams: [] }], clientId: "fixture-client" };
  const legacyDigest = `sha256:${createHash("sha256").update(JSON.stringify(terms)).digest("base64url")}`;
  assert.equal(computeHostedMcpPickerReviewDigest(terms), legacyDigest);
  assert.equal(computeHostedMcpPickerReviewDigest({ ...terms, display_values: [] }), legacyDigest);
  const detail = { id: "sources[fixture].streams[notes].display.detail", language: "en", value: "A shown line." };
  assert.notEqual(computeHostedMcpPickerReviewDigest({ ...terms, display_values: [detail] }), legacyDigest);
  const retained = { review_digest: computeHostedMcpPickerReviewDigest({ ...terms, display_values: [detail] }), display_values: [detail] };
  assert.deepEqual(redactSpineEventForPublic({ object_id: "grant-a", object_type: "grant", data: retained }).data, retained);
  const old = { review_digest: legacyDigest };
  assert.deepEqual(redactSpineEventForPublic({ object_id: "grant-old", object_type: "grant", data: old }).data, old);
});

// A CIMD client whose self-described `client_display.name` ("ChatGPT")
// differs from its verified origin identity ("https://chatgpt.com") — the
// scenario FIX 3's H1 must distinguish (verified origin vs. self-described
// name, never presenting the latter as verified).
const CIMD_CLIENT_SELF_DESCRIBED = {
  client_display: { name: "ChatGPT" },
  client_id: "https://chatgpt.com/oauth/abc123/client.json",
  registration_mode: "client_id_metadata_document",
};

// A pre-registered client with no distinct self-described name beyond its
// registration-time display name — the H1 must fall back to the single-name
// form (no parenthetical) since there is nothing to distinguish.
const PREREGISTERED_CLIENT = {
  client_display: { name: "Demo App" },
  client_id: "client_demo",
  registration_mode: "pre_registered_public",
};

// Returns the array of full `<input ...>` tags matching a marker attribute.
function inputsWith(html: string, marker: string): string[] {
  return [...html.matchAll(new RegExp(`<input[^>]*${marker}[^>]*>`, "g"))].map((m) =>
    mustExist(m[0], "match must have a full-match group")
  );
}

function isChecked(tag: string): boolean {
  return /\schecked(?:\s|\/|>|")/.test(tag);
}

// ── Acceptance criterion 1: sources collapsed by default ─────────────────────

test("every picker source <details> renders collapsed (no open attribute)", async () => {
  const html = await renderPicker();
  const details = [...html.matchAll(/<details class="hosted-ui-option-source"[^>]*>/g)].map((m) => m[0]);
  assert.ok(details.length >= 2, "render must contain at least the two registered source <details>");
  for (const tag of details) {
    assert.equal(/\sopen(?:\s|>|")/.test(tag), false, "source <details> must not carry the open attribute");
  }
});

// ── Acceptance criterion 2: bulk affordances present ─────────────────────────

test("picker exposes the two bulk selection controls", async () => {
  const html = await renderPicker();
  assert.match(html, /data-hosted-mcp-select-sources>Select all</);
  assert.match(html, /data-hosted-mcp-clear-sources>Clear</);
  assert.doesNotMatch(html, /data-hosted-mcp-(?:expand|collapse)-all|hosted-ui-toolbar-divider/);
  // The 54 per-source buttons are gone: the tri-state parent checkbox already
  // selects and clears its own source, and 27 sources x 2 buttons was the
  // page compensating for a list that should have been shorter.
  assert.equal(html.includes("data-hosted-mcp-select-streams"), false, "no per-source select-every button");
  assert.equal(html.includes("data-hosted-mcp-clear-streams"), false, "no per-source clear button");
});

// ── Acceptance criterion 3: nothing preselected on first render ──────────────

test("no source and no stream checkbox is checked on first render", async () => {
  const html = await renderPicker();
  const sourceBoxes = inputsWith(html, "data-hosted-mcp-source-checkbox");
  const streamBoxes = inputsWith(html, "data-hosted-mcp-stream-checkbox");

  // Guard against vacuous pass.
  assert.ok(sourceBoxes.length >= 2, "render must contain source checkboxes");
  assert.ok(streamBoxes.length >= 2, "render must contain stream checkboxes");

  assert.equal(sourceBoxes.filter(isChecked).length, 0, "no source may be pre-checked");
  assert.equal(streamBoxes.filter(isChecked).length, 0, "no stream may be pre-checked");

  // The derived "source participates" state must also start false everywhere,
  // so a source is never selected-with-streams-clear by default.
  const groups = [...html.matchAll(/<details class="hosted-ui-option-source"[^>]*>/g)].map((m) => m[0]);
  assert.equal(groups.length, sourceBoxes.length, "one source group per source checkbox");
  for (const group of groups) {
    assert.match(group, /data-source-selected="false"/, "each source group starts unselected");
  }
});

test("the source picker keeps its posted field names and values", async () => {
  const html = await renderPicker();
  const form = html.match(/<form method="POST" action="\/oauth\/authorize\/mcp-package"[^>]*>[\s\S]*?<\/form>/);
  assert.ok(form, "the package picker form remains present");
  const inputs = [...form[0].matchAll(/<input\b[^>]*>/g)].map((match) => mustExist(match[0], "input tag exists"));
  const attribute = (tag: string, name: string): string => {
    const match = new RegExp(`\\b${name}="([^"]*)"`).exec(tag);
    assert.ok(match, `${name} attribute exists`);
    return match[1] ?? "";
  };
  const namedInputs = inputs.map((tag) => [attribute(tag, "name"), attribute(tag, "value")] as const);

  // The render copy may change; hidden OAuth/CSRF inputs and their values may not.
  assert.deepEqual(
    namedInputs.filter(([name]) => ["_csrf", "review_digest", "decision_digest", "client_id", "redirect_uri", "response_type", "scope", "state", "code_challenge", "code_challenge_method"].includes(name)),
    [
      ["_csrf", "csrf-token"],
      ["review_digest", "sha256:woNYc5EqJJv98C_bWD8wGPV5Vm6HB70vPj1sO64uek4"],
      ["decision_digest", ""],
      ["client_id", "client_demo"],
      ["redirect_uri", "https://client.example/callback"],
      ["response_type", "code"],
      ["scope", "mcp"],
      ["state", "render-test"],
      ["code_challenge", "a".repeat(43)],
      ["code_challenge_method", "S256"],
    ]
  );

  const sourceIds = [
    [SPOTIFY_ID, "cin_spotify_1"],
    [GITHUB_ID, "cin_github_url"],
    [GITHUB_ID, "cin_github_placeholder"],
    [GITHUB_ID, "cin_github_echo"],
  ] as const;
  assert.deepEqual(
    namedInputs.filter(([name]) => name === "selection").map(([, value]) => value).sort(),
    sourceIds.map(([connectorId, connectionId]) => encodeHostedMcpSelection({ connectorId, connectionId })).sort()
  );
  const expectedStreams = sourceIds.flatMap(([connectorId, connectionId]) =>
    (MANIFESTS[connectorId]?.streams ?? []).map(({ name }) =>
      encodeHostedMcpStreamSelection({ connectorId, connectionId, streamName: name })
    )
  );
  assert.deepEqual(
    namedInputs.filter(([name]) => name === "stream").map(([, value]) => value).sort(),
    expectedStreams.sort()
  );
  // One question, one field: the older two fields are no longer drawn.
  assert.deepEqual(namedInputs.filter(([name]) => name === "grant_duration"), [
    ["grant_duration", "24h"],
    ["grant_duration", "90d"],
    ["grant_duration", "1y"],
    ["grant_duration", "never"],
    ["grant_duration", "custom"],
  ]);
  // "Pick a date" posts its day in its own field, bounded as the server bounds it.
  const bounds = grantExpiryDateBounds();
  const date = inputs.find(tag => attribute(tag, "name") === "grant_end_date");
  assert.ok(date, "the date is posted from its own input");
  assert.deepEqual(
    ["type", "value", "min", "max", "aria-label"].map(name => attribute(date, name)),
    ["date", "", bounds.min, bounds.max, "End date (UTC)"]
  );
  // The label is visible, as on the console; without scripts the browser's field stands under it and the
  // scripted overlay face stays hidden.
  assert.match(html, /<label class="hosted-ui-end-date-control"><span data-hosted-mcp-end-date-label>End date \(UTC\)<\/span>/);
  assert.match(html, /data-hosted-mcp-end-date-display hidden/);
  assert.equal(namedInputs.some(([name]) => name === "access_mode" || name === "grant_expiry"), false);
  // Each radio names the pair the page script hashes; the server expands the same pair.
  assert.deepEqual(
    Array.from(html.matchAll(/name="grant_duration" value="([^"]+)" data-access-mode="([^"]*)" data-grant-expiry="([^"]*)"/g)).map((m) => m.slice(1)),
    [["24h", "single_use", ""], ["90d", "continuous", "90d"], ["1y", "continuous", "1y"], ["never", "continuous", "never"], ["custom", "continuous", ""]]
  );

  assert.match(html, /name="decision" value="cancel" formaction="\/oauth\/authorize\/mcp-package\/cancel" formnovalidate/);
  assert.match(html, /name="decision" value="allow"/);
});

// Both approval pages offer the same kinds: the six bookkeeping kinds the app's page never offered are not offered
// here either. Offering less never lets a page approve more; the issuer still grants only the names posted.
test("the server-drawn page leaves out the bookkeeping kinds the app's page leaves out", async () => {
  const bookkeeping = ["backup_inventory", "cache_inventory", "coverage_diagnostics", "config_inventory", "context_mode", "session_index"];
  const manifest = {
    ...mustExist(MANIFESTS[SPOTIFY_ID], "spotify manifest"),
    streams: [{ description: "Tracks you saved", name: "saved_tracks" }, ...bookkeeping.map((name) => ({ description: null, name }))],
  };
  const html = await renderPicker(makeCaps({
    getConnectorManifest: async (connectorId: string) => (connectorId === SPOTIFY_ID ? manifest : MANIFESTS[connectorId] ?? null),
  }));
  const offered = Array.from(html.matchAll(/data-stream-name="([^"]+)"/g), (match) => match[1]);
  assert.ok(offered.includes("saved_tracks"), "control: the person's own kind is offered");
  for (const name of bookkeeping) {
    assert.equal(offered.includes(name), false, `${name} is not offered`);
    assert.equal(isApprovalOfferedKind(name), false, `${name}: the shared rule the app's page also reads`);
  }
});

// ── Acceptance criterion 4: placeholder/URL labels not owner-visible ─────────

test("redundant URL / placeholder connection labels never surface as owner-visible names", async () => {
  const html = await renderPicker();

  // The connector id legitimately appears inside machine-only carriers — the
  // opaque `data-source-key` hook and the base64url `value="..."` form
  // payloads — so a blanket substring check would be wrong. "Owner-visible"
  // means rendered text nodes: the content between `>` and `<`. The three
  // adversarial GitHub bindings (URL display name, `cin_*` placeholder, label
  // echoing the connector) must produce only stable account numbers.
  const textNodes = [...html.matchAll(/>([^<]+)</g)].map((m) => mustExist(m[1], "capture group must exist"));
  for (const text of textNodes) {
    assert.equal(
      text.includes("https://registry.pdpp.dev/connectors/github"),
      false,
      `a registry-URL display name must never render as visible text (saw: ${text.trim().slice(0, 60)})`
    );
    assert.doesNotMatch(text, /Account · (?:ceholder|hub_echo|thub_url)/);
    assert.equal(
      text.includes("cin_github_placeholder"),
      false,
      `a cin_* placeholder must never render as visible text (saw: ${text.trim().slice(0, 60)})`
    );
  }

  // The three unnamed GitHub connections use numbers; Spotify keeps its saved name.
  const connectionNames = [...html.matchAll(/<span class="hosted-ui-connection-name"[^>]*><bdi>([^<]*)<\/bdi><\/span>/g)].map((m) =>
    mustExist(m[1], "capture group must exist")
  );
  assert.deepEqual(
    connectionNames.sort((a, b) => a.localeCompare(b)),
    ["Account 1", "Account 2", "Account 3", "Personal listening"],
    "the picker shows only safe account labels"
  );

  // The connector type label itself stays clean (no scheme leak in the row title).
  // A service with several data sources (GitHub here) is named once, in its heading.
  const typeLabels = [
    ...[...html.matchAll(/<span class="hosted-ui-connector-type"><bdi>([^<]*)<\/bdi><\/span>/g)].map((m) => mustExist(m[1], "capture group must exist")),
    ...[...html.matchAll(/data-hosted-mcp-service-head[^>]*>[\s\S]*?<span><bdi>([^<]*)<\/bdi><\/span>/g)].map((m) => mustExist(m[1], "capture group must exist")),
  ];
  assert.ok(typeLabels.includes("Spotify") && typeLabels.includes("GitHub"), "connector type labels are human names");
  for (const label of typeLabels) {
    assert.equal(label.includes("https"), false, "connector type label must not leak a URL scheme");
  }
});

test("picker rows distinguish filtered-out names by sign-in or account number", async () => {
  const caps = makeCaps({
    listActiveBindingsForGrant: async ({ connectorId }) => connectorId === GITHUB_ID ? [
      { ...BINDINGS[GITHUB_ID]![0]!, createdAt: "2026-03-03T12:00:00Z" },
      {
        ...BINDINGS[GITHUB_ID]![1]!,
        createdAt: "2026-03-04T12:00:00Z",
        sourceBinding: { verified_identity: "practice@example.test" },
      },
      BINDINGS[GITHUB_ID]![2]!,
    ] : [],
  });
  const html = await renderPicker(caps);
  const names = [...html.matchAll(/<span class="hosted-ui-connection-name"[^>]*><bdi>([^<]*)<\/bdi><\/span>/g)].map(match => match[1]);
  assert.deepEqual(names, ["Account 1", "Account 2", "practice@example.test"]);
});

test("typing a numbered account label still finds it in the filter", async () => {
  const caps = makeCaps({
    listActiveBindingsForGrant: async ({ connectorId }) => connectorId === GITHUB_ID ? [
      { ...BINDINGS[GITHUB_ID]![0]!, createdAt: "2026-03-03T12:00:00Z" },
      { ...BINDINGS[GITHUB_ID]![1]!, createdAt: "2026-03-04T12:00:00Z" },
    ] : [],
  });
  const html = await renderPicker(caps);
  const filterTexts = [...html.matchAll(/data-filter-text="([^"]*)"/g)].map(match => match[1] ?? "");
  assert.ok(filterTexts.some(text => text.includes("account 1")), "the visible account number is part of what the filter searches");
  // Run the page's own needle line, so the typed text is read the way the page reads it.
  const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
  const needleLine = /const needle = (query[^;]*);/.exec(script);
  assert.ok(needleLine, "the filter script reads the typed text into a needle");
  const needleOf = new Function("query", `return ${needleLine[1]};`) as (query: string) => string;
  for (const typed of ["Account 1", "account 1", "account  1"]) {
    assert.ok(
      filterTexts.some(text => text.includes(needleOf(typed))),
      `typing "${typed}" finds the first account`,
    );
  }
});

test("a filtered review keeps the account number it had in the source list", async () => {
  const bindings = ["cin_first1234", "cin_second5678", "cin_third9012"].map(connectorInstanceId => ({
    _display: "Work",
    connectorInstanceId,
  }));
  const caps = makeCaps({
    listActiveBindingsForGrant: async () => [...bindings].reverse(),
    listRegisteredConnectorIds: async () => [SPOTIFY_ID],
  });
  const picker = await listHostedMcpPickerRows(caps, "owner_local");
  const secondId = "cin_second5678";
  const expected = picker.find(row => row.connectionId === secondId)?.connectionName;
  assert.equal(expected, "Work · Account 2");
  const pending = {
    request: {
      selection: { streams: [{ name: "top_artists", instance_ids: [secondId] }] },
      source_binding: { id: SPOTIFY_ID, kind: "connector" },
    },
  };
  const names = await resolvePendingSourceNames(pending, createConsentSourceNameLookup(caps), "owner_local");
  const reviewed = renderPendingGrantConsentHtml(pending, "request-uri", null, "_csrf", "PDPP", ui, names);
  assert.match(reviewed.replace(/<[^>]+>/gu, " "), /Spotify · Account 2/);
  assert.doesNotMatch(reviewed.replace(/<[^>]+>/gu, " "), /cond5678/);
});

test("picker row meta never repeats a URL-shaped connector id as the technical key", async () => {
  const html = await renderPicker();
  const metas = [...html.matchAll(/<span class="hosted-ui-option-meta"[^>]*><bdi>([^<]*)<\/bdi><\/span>/g)].map((m) =>
    mustExist(m[1], "capture group must exist")
  );
  assert.ok(metas.length >= 2, "each source row carries a meta line");
  for (const meta of metas) {
    assert.equal(meta.includes("https"), false, "row meta must not echo a registry URL");
    assert.equal(meta.includes("/connectors/"), false, "row meta must not echo a registry URL path");
    assert.match(meta, /^0 of \d+ types? of data$/, "row meta counts selected types out of all offered, not held records");
    assert.equal(/\bstreams?\b/.test(meta), false, '"stream" is a protocol noun, not owner-facing copy');
  }
});

// ── listHostedMcpPickerRows: internal connectors excluded, labels canonical ──

test("listHostedMcpPickerRows skips internal connectors and emits canonical owner labels", async () => {
  const rows = await listHostedMcpPickerRows(makeCaps(), "owner_local");

  // Internal connector excluded; Spotify (1 binding) + GitHub (3 bindings) = 4 rows.
  assert.equal(rows.length, 4, "internal connector excluded; one row per active binding");
  assert.ok(
    rows.every((r) => r.connectorId !== INTERNAL_ID),
    "internal connector must never appear as a picker row"
  );

  // Connector type labels are the human manifest names, never the URL id.
  for (const row of rows) {
    assert.ok(
      ["Spotify", "GitHub"].includes(row.connectorTypeLabel),
      `clean type label, got ${row.connectorTypeLabel}`
    );
  }

  // GitHub gets stable numbers; Spotify keeps its distinct name.
  const names = rows.map((r) => r.connectionName).filter(Boolean);
  assert.deepEqual(names.sort(), ["Account 1", "Account 2", "Account 3", "Personal listening"]);
});

// Sweep B row 117: the picker lists sources in the order a person reads them: numbers as numbers, case ignored.
test("the picker lists accounts of one type with numbers read as numbers and case ignored", async () => {
  const names = ["Library 10", "library 2", "Library 1", "Library 11", "Library 20"];
  const caps = makeCaps({
    listActiveBindingsForGrant: async () =>
      names.map((_display, index) => ({ _display, connectorInstanceId: `cin_library_${index}_abcd` })),
    listRegisteredConnectorIds: async () => [SPOTIFY_ID],
  });
  const rows = await listHostedMcpPickerRows(caps, "owner_local");
  assert.deepEqual(rows.map((row) => row.connectionName), ["Library 1", "library 2", "Library 10", "Library 11", "Library 20"]);
});

// ── Instances-not-catalog fix: an unheld connector renders no row at all ─────
//
// Root cause (owner-reported): the picker rendered one row per REGISTERED
// connector, including connectors the owner has never connected (e.g. Oura
// sleep/readiness/activity appeared for an owner with no Oura connection at
// all). Selecting such a row — or a "select all" over the rendered rows —
// produced `{"error":"source.authorization_details_invalid"}`: the AS has no
// eligible connector instance to satisfy a grant against a connector the
// owner does not hold. The fix: the picker must render only what the owner's
// instance actually has, not the static connector catalog. A connector with
// zero active bindings now yields NO row, and a "select all" over what
// remains can never name an uninstalled connector.
test("a connector with zero bindings yields no picker row at all", async () => {
  const caps = makeCaps({
    listActiveBindingsForGrant: async () => [],
    listRegisteredConnectorIds: async () => [SPOTIFY_ID],
    // Must not even be consulted for a connector with zero bindings — there
    // is no connection to ask about. If this fires, buildConnectorPickerRows
    // regressed to querying holdings for a source the owner was never asked
    // to grant anything real from.
    listKnownEmptyStreams: () => {
      throw new Error("listKnownEmptyStreams must not be called for an unheld connector");
    },
  });
  const rows = await listHostedMcpPickerRows(caps, "owner_local");
  assert.deepEqual(rows, [], "a registered-but-unconnected connector must render no picker row");
});

test("a mix of held and unheld connectors renders rows only for the held ones", async () => {
  const caps = makeCaps({
    listActiveBindingsForGrant: async ({ connectorId }: { connectorId: string }) =>
      connectorId === SPOTIFY_ID ? (BINDINGS[SPOTIFY_ID] ?? []) : [],
    listRegisteredConnectorIds: async () => [SPOTIFY_ID, GITHUB_ID],
  });
  const rows = await listHostedMcpPickerRows(caps, "owner_local");
  assert.equal(rows.length, 1, "only the connected connector (Spotify) yields a row");
  const row = mustExist(rows[0], "the Spotify row must exist");
  assert.equal(row.connectorId, SPOTIFY_ID);
  assert.equal(
    rows.some((r) => r.connectorId === GITHUB_ID),
    false,
    "GitHub has zero active bindings and must not appear"
  );
});

test("an active-binding storage failure is not rendered as an unconnected source", async () => {
  const caps = makeCaps({
    listActiveBindingsForGrant: async () => {
      throw new Error("injected storage failure");
    },
    listRegisteredConnectorIds: async () => [SPOTIFY_ID],
  });

  await assert.rejects(
    listHostedMcpPickerRows(caps, "owner_local"),
    ActiveBindingLookupError,
    "a failed active-binding lookup must remain distinguishable from an honest empty binding list"
  );
});

test("a connected source with nothing synced yet still counts and offers every type", async () => {
  const caps = makeCaps({
    listRegisteredConnectorIds: async () => [SPOTIFY_ID],
  });
  const [row] = await listHostedMcpPickerRows(caps, "owner_local");
  assert.ok(row);
  const html = await renderPicker(caps);
  assert.match(html, />0 of \d+ types of data</, "a connected source with nothing synced yet still says what it offers");
  assert.ok(inputsWith(html, "data-hosted-mcp-stream-checkbox").some(input => !/\sdisabled/.test(input)));
});

// ── Anti-over-correction guard: a HELD connector still renders its real streams ──
//
// The fix must not degrade a connector the owner genuinely holds. GitHub's
// manifest declares 3 streams (repositories, starred_repos, issues); this
// connection has synced records for only 2 of them. All 3 stay offered, and
// the row counts ticked of those offered, as the console's does.
test("a held connector offers its whole catalog and counts ticked of what it offers", async () => {
  const emptyByConnection: Record<string, string[]> = {
    cin_github_echo: ["starred_repos"],
  };
  const caps = makeCaps({
    listActiveBindingsForGrant: async ({ connectorId }: { connectorId: string }) =>
      connectorId === GITHUB_ID ? [BINDINGS[GITHUB_ID]?.[2] as FixtureBinding] : [],
    listRegisteredConnectorIds: async () => [GITHUB_ID],
    listKnownEmptyStreams: async ({ connectorInstanceId }: { connectorInstanceId: string | null }) =>
      Promise.resolve((connectorInstanceId && emptyByConnection[connectorInstanceId]) || []),
  });
  const rows = await listHostedMcpPickerRows(caps, "owner_local");
  assert.equal(rows.length, 1, "GitHub's single connected binding yields one row");
  const row = mustExist(rows[0], "the GitHub connection row must exist");

  const html = await renderPicker(caps);
  assert.match(html, />0 of 3 types of data</, "the count is ticked of the 3 types the row offers");

  // The full manifest catalog must still be present in the grantable stream
  // list — including `starred_repos`, which has no data yet — so the owner
  // can still choose to pre-authorize it. Real data the owner DOES hold
  // (repositories, issues) must also still be present: this is the anti-
  // hiding guard (P1: no data known to the system may be invisible).
  const grantableNames = row.streams.map((s) => s.name).sort();
  assert.deepEqual(
    grantableNames,
    ["issues", "repositories", "starred_repos"],
    "every manifest stream stays selectable regardless of whether it currently holds data"
  );
  // Only the type read as empty carries the note; the others hold records or were not read.
  assert.deepEqual(
    row.streams.filter((s) => s.knownEmpty).map((s) => s.name),
    ["starred_repos"],
  );
  assert.equal((html.match(/data-hosted-mcp-nothing-copied/g) ?? []).length, 1, "the note appears once, on the empty type");
});

// ── Acceptance criterion 5: orphaned-stream rejection is user-friendly ───────
// The server-side ignore-orphan-streams behavior is covered end-to-end in
// hosted-mcp-oauth.test.js. Here we pin the *render-layer* guards that make
// that path reachable without a raw-JSON error page: the client-side
// validation messages and the inline error banner the form surfaces instead.

test("picker carries the source-first validation guards and an inline error banner (no raw error page)", async () => {
  const html = await renderPicker();

  // The form-level error region the picker JS writes into (instead of
  // navigating to a JSON error). Starts hidden.
  const banner = html.match(/<div[^>]*data-hosted-mcp-picker-error[^>]*>/);
  assert.ok(banner, "picker renders an inline error region");
  assert.match(banner[0], /role="alert"/, "error region is an assertive live region");
  assert.match(banner[0], /\shidden(?:\s|>|")/, "error region starts hidden");

  // The two guard messages that keep an orphaned stream / sourceless submit
  // from ever reaching the server as a confusing grant.
  // server-consent.md item 2: validation uses the same plain record wording.
  assert.match(html, /Tick at least one data source\./, "guards against a sourceless submit");
  assert.match(
    html,
    /Choose data from each selected source, or clear the source/i,
    "guards against a selected source with no checked data"
  );

  // The picker JS derives the source checkbox from its checked streams, so a
  // source cannot stay selected while every stream is clear — the structural
  // root of the "stream-without-source" defect.
  assert.match(html, /sourceBox\.checked = selected/, "source checked state is derived from streams");
  assert.match(html, /event\.preventDefault\(\)/, "invalid submits are blocked client-side, not posted raw");
});

// ── Acceptance criterion 6: SLVP owner-facing copy ───────────────────────────
// The picker's behavior was already correct on `main`; the remaining UAT gap was
// comprehension — the copy read like a technical demo and explained the model
// twice. These assertions pin the polished owner-facing copy so the source =
// its-streams model, the "no streams checked = not shared" rule, and the honest
// retention caveat survive future refactors of the pure render helper.

test("picker copy carries no instructions for its own checkbox, and no revoke promise the product cannot keep", async () => {
  const html = await renderPicker();

  // The ~70 words that used to teach the owner how a tri-state checkbox
  // works are gone. Explanatory copy at that density signals a broken
  // control, and this one was never broken — the parent already goes
  // `indeterminate` on partial selection. Pin the deletion so it does not
  // creep back.
  assert.equal(html.includes("A source is its streams"), false, "the checkbox model is not explained in prose");
  assert.equal(
    html.includes("Check one stream to share just that stream"),
    false,
    "single-stream grants are discoverable from the control, not from a sentence about it"
  );

  // The revoke promise is stated at the granularity the product actually
  // delivers. Per-source revoke has a route and no UI, so promising it is a
  // reversibility claim the owner cannot act on.
  assert.equal(
    /revoke any source you approve/i.test(html),
    false,
    "no per-source revoke promise: the route exists but no UI calls it"
  );
  assert.match(html, /You can stop this app reading your data later in DataConnect\./i, "the access reminder remains available in Details");
  assert.equal(html.includes("retention limit"), false, 'copy avoids the jargon "retention limit"');

  // No technical-demo phrasing or registry leakage in the *visible prose*. The
  // connector id legitimately rides inside machine-only carriers (the opaque
  // `data-source-key` hook and base64url form `value="..."` payloads), so we
  // inspect rendered text nodes only — the content between `>` and `<`.
  const textNodes = [...html.matchAll(/>([^<]+)</g)].map((m) => mustExist(m[1], "capture group must exist"));
  for (const text of textNodes) {
    assert.equal(text.includes("registry.pdpp.dev"), false, "copy never leaks a registry URL as visible text");
    assert.equal(/\bcin_[a-z0-9]/i.test(text), false, "copy never leaks a cin_ id as visible text");
  }
});

test("no owner-facing sentence appears twice on the page", async () => {
  const html = await renderPicker(makeCaps(), { client: CIMD_CLIENT_SELF_DESCRIBED });
  // Each connected account can offer the same data types. A list of names
  // belongs on each of those rows and is not a duplicated sentence.
  const withoutPreviews = html.replace(/<span class="hosted-ui-option-preview">[\s\S]*?<\/span>/gu, "");
  // Rendered text only — the connector id legitimately repeats inside opaque
  // machine carriers (`data-source-key`, base64url form values).
  const sentences = [...withoutPreviews.matchAll(/>([^<]+)</g)]
    .map((m) => mustExist(m[1], "capture group must exist").trim())
    // Long enough to be prose rather than a label, number, or stream name.
    .filter((text) => text.length > 40);
  const seen = new Map<string, number>();
  for (const sentence of sentences) {
    seen.set(sentence, (seen.get(sentence) ?? 0) + 1);
  }
  const duplicated = [...seen.entries()].filter(([, count]) => count > 1).map(([text]) => text);
  assert.deepEqual(duplicated, [], "every owner-facing sentence is said once");
});

// ── Empty-state: no sources registered ───────────────────────────────────────

test("empty connector set renders a calm owner message with no form controls", async () => {
  const caps = makeCaps({ listRegisteredConnectorIds: async () => [INTERNAL_ID] });
  const html = await renderPicker(caps);
  assert.match(html, /You haven&#39;t connected any data sources yet/i, "owner sees a plain empty-state message");
  // The empty picker must not be a dead end — an owner who reaches it can
  // still refuse, and is told what to do next.
  assert.match(html, /Connect one, then start this request again/i, "the empty state names the way out");
  assert.match(html, /value="cancel"/, "refusal is reachable even with nothing to grant");
  assert.match(html, /<a class="hosted-ui-button" data-variant="ghost" href="\/">Go to Home<\/a>/, "Home is offered, as on the console's empty approval");
  assert.equal(inputsWith(html, "data-hosted-mcp-source-checkbox").length, 0, "no source checkboxes in empty state");
  assert.equal(html.includes("data-hosted-mcp-select-sources"), false, "no bulk toolbar in empty state");
});

// ── The picker's own purpose is shown as the server's ───────────────────────
// The app sends no `authorization_details` here: this picker writes one fixed purpose into every grant it issues. The
// owner reads that purpose before approving, and reads that the server wrote it. It is never worded as the app's claim.

test("picker shows its default purpose as the server's own words, never as the app's claim", async () => {
  const html = await renderPicker(makeCaps(), { client: CIMD_CLIENT_SELF_DESCRIBED });
  const seen = html
    .replace(/<(?:style|script)\b[\s\S]*?<\/(?:style|script)>/gi, " ")
    .replace(/<[^>]+>/g, " ");
  for (const text of [
    "Used for",
    "context for your AI assistant",
    "says this is for",
    "says: “",
    "says it wants your data",
    "Purpose description",
    "The app says",
  ]) {
    assert.equal(seen.includes(text), false, `the default purpose reaches the owner as "${text}"`);
  }
  assert.ok(
    seen.includes(`did not say what it wants your data for. DataConnect recorded this purpose: “${HOSTED_MCP_PICKER_PURPOSE_DESCRIPTION}”`)
  );
  assert.equal(
    html.includes(HOSTED_MCP_PICKER_PURPOSE_CODE),
    false,
    "the registry purpose code is a protocol identifier, not owner-facing copy — it stays in the grant and audit record"
  );
  assert.equal(html.includes("What this server sets and what the app said"), false, "no block exists to hold a default purpose");
});

// An app whose identity document address DataConnect verified: the one kind whose name a sentence may state.
const VOUCHED_CHATGPT = { displayName: "ChatGPT", isUnverified: false, verifiedDomain: "chatgpt.com", nameNotice: null, setUpOnServer: false };
const UNVOUCHED_CHATGPT = { ...VOUCHED_CHATGPT, isUnverified: true, verifiedDomain: null };

// Risk: an app that proved nothing, calling itself "ChatGPT", was the subject of "ChatGPT says: …" under a headline that
// says "An app". Oracle: the purpose line for the same words with and without a verified address.
test("the purpose names the app as its subject only when DataConnect vouches for the name", () => {
  const purposes = [{ declared: true, purpose_code: "assist.search", purpose_description: "Rank my client streams, then tokens!" }];
  assert.equal(renderPurposeLines(UNVOUCHED_CHATGPT, purposes, ui), '<p class="pdpp-caption"><bdi>This app says: “Rank my client streams, then tokens!”</bdi></p>');
  assert.match(renderPurposeLines({ ...UNVOUCHED_CHATGPT, nameNotice: "This app did not provide a name." }, purposes, ui), /This app says: /);
  assert.match(renderPurposeLines(VOUCHED_CHATGPT, purposes, ui), /ChatGPT says: /);
});

test("the app's own purpose is quoted word for word, as the console quotes it", () => {
  // The console's consent-screen runtime test asserts this same sentence for the same words.
  const lines = renderPurposeLines(VOUCHED_CHATGPT, [
    { declared: true, purpose_code: "assist.search", purpose_description: "Rank my client streams, then tokens!" },
  ], ui);
  assert.equal(lines, '<p class="pdpp-caption"><bdi>ChatGPT says: “Rank my client streams, then tokens!”</bdi></p>');
});

test("a purpose the app declared is shown as the app's claim, even when it matches the picker default", () => {
  const lines = renderPurposeLines(VOUCHED_CHATGPT, [
    { declared: false, purpose_code: HOSTED_MCP_PICKER_PURPOSE_CODE, purpose_description: HOSTED_MCP_PICKER_PURPOSE_DESCRIPTION },
    { declared: true, purpose_code: HOSTED_MCP_PICKER_PURPOSE_CODE, purpose_description: HOSTED_MCP_PICKER_PURPOSE_DESCRIPTION },
    { declared: true, purpose_code: "assist.search", purpose_description: "Help me plan meals." },
  ], ui);
  assert.match(lines, /ChatGPT says: “Help me plan meals\.”/);
  assert.ok(lines.includes(HOSTED_MCP_PICKER_PURPOSE_DESCRIPTION), "an app-declared purpose remains visible when its words match the picker default");
  assert.equal(lines.split("ChatGPT says: “").length - 1, 2, "duplicate declared wording is shown once");
  assert.equal(
    renderPurposeLines(VOUCHED_CHATGPT, [{ declared: false, purpose_code: HOSTED_MCP_PICKER_PURPOSE_CODE, purpose_description: HOSTED_MCP_PICKER_PURPOSE_DESCRIPTION }], ui),
    `<p class="pdpp-caption" data-authorship="protocol"><bdi>ChatGPT did not say what it wants your data for. DataConnect recorded this purpose: “${HOSTED_MCP_PICKER_PURPOSE_DESCRIPTION}”</bdi></p>`,
    "a purpose that the app did not state is shown as the server's"
  );
});

// ── FIX 1: retention is a structured policy declaration, not enforcement ─────

test("picker never states a retention the client did not declare", async () => {
  const html = await renderPicker(makeCaps(), { client: CIMD_CLIENT_SELF_DESCRIBED });

  // The defect this pins: the page told the owner "data it reads is deleted
  // within 90 days". Read plainly, the subject is what the APP does —
  // ChatGPT never promised it, and this server has no mechanism to cause it
  // (spec-core.md:948 — PDPP does not retroactively reach into client-side
  // data stores; :951 — retention is a commitment BY the recipient). No
  // feature can make that sentence true, so the only fix is to state the
  // absence.
  assert.match(
    html,
    /ChatGPT did not say how long it keeps the data it receives\./,
    "the absence is stated, naming the app whose silence it is"
  );
  assert.equal(
    /deleted within 90\s*days/i.test(html),
    false,
    "the server must never tell the owner the client deletes their data on a schedule the client never accepted"
  );
  // The blanket ban on the string "90 days" was a proxy for "no fabricated
  // retention window", and it stopped working once grant expiry became a real
  // control whose bounded default is 90 days. These are different facts:
  // retention is a promise the RECIPIENT makes about data it already holds and
  // this server cannot enforce (spec-core.md:951), while grant expiry is when
  // this server stops honoring the grant — something it does enforce. So the
  // assertion now targets the fabrication rather than the number: any "90
  // days" on this page must belong to the duration control.
  const retentionBlock = html.slice(html.indexOf("did not say how long"), html.indexOf("did not say how long") + 400);
  assert.equal(/90\s*days/i.test(retentionBlock), false, "no fabricated retention window in the retention block");
  // The no-script bar line and each choice's `data-length` say the choice's own length ("for 90 days"): that is
  // the duration control's wording, not a retention claim.
  const withoutLengthFallbacks = html.replace(/<noscript>[\s\S]*?<\/noscript>/g, "").replace(/data-length="[^"]*"/g, "");
  for (const match of withoutLengthFallbacks.matchAll(/90 days/g)) {
    const context = withoutLengthFallbacks.slice(Math.max(0, (match.index ?? 0) - 1200), match.index);
    assert.match(
      context,
      /data-hosted-mcp-grant-duration/,
      "every '90 days' on the page must be the duration control, never a retention claim"
    );
  }
  assert.equal(html.includes("P90D"), false, "no retention bound is asserted at all");

  // State the app's retention after the keep sentence and before the owner chooses sources.
  assert.match(
    html,
    /ChatGPT may keep what it has already read\.[\s\S]*ChatGPT did not say how long it keeps the data it receives\.[\s\S]*aria-label="Data sources"/
  );
  assert.equal(
    /aria-label="Data retention"[^>]*>[\s\S]{0,120}Your server enforces/.test(html),
    false,
    "retention must never render under the 'Your server enforces' eyebrow — it is not enforced"
  );
});

// ── Trust varies, which is what makes the unverified state mean anything ──

test("an app without a verified domain says so, with a monogram and no logo", async () => {
  // The counterpart to the domain-verified case: this client registered
  // without publishing a metadata document at an https client_id, so nothing
  // about it has been verified and the surface must say so plainly.
  const html = await renderPicker(makeCaps(), { client: PREREGISTERED_CLIENT });

  assert.ok(html.includes(unverifiedAppWarning), "an app without a domain remains unverified");
  assert.doesNotMatch(html, /data-approval-address><bdi>[^<]*not verified/i);
  const identity = html.match(/<section class="[^"]*hosted-ui-consent-identity[^"]*">[\s\S]*?<\/section>/)?.[0];
  assert.ok(identity, "the app identity section is present");
  assert.match(identity, /After you approve, you go back to client\.example/, "the return host stays with the app identity");
  assert.equal(identity.split(unverifiedAppWarning).length - 1, 1, "the app identity shows one verification warning");
  assert.equal(html.includes("Verified domain"), false, "nothing was verified, so nothing is claimed");
  // spec-core.md:676 — never a remote logo for a client with no positive
  // trust signal. The monogram is the safe stand-in.
  assert.match(html, /hosted-ui-client-monogram[^>]*><bdi>DA<\/bdi></, "a two-letter monogram stands in for the logo");
  assert.equal(/<img[^>]+logo/i.test(html), false, "no logo image is fetched or rendered for an unverified client");
});

test("the approval summary uses the console's unverified website wording", () => {
  const html = renderPendingGrantConsentHtml(
    {
      request: {
        client: PREREGISTERED_CLIENT,
        selection: { streams: [{ name: "top_artists" }] },
        source_binding: { id: "spotify", kind: "connector" },
      },
    },
    "request-uri",
    null,
    "_csrf",
    "DataConnect",
    ui
  );
  // server-consent-r3 P3: use the console wording for an app without a verified domain.
  // message-order-3 requires the console warning words on single consent.
  assert.ok(html.includes(unverifiedAppWarning));
  assert.doesNotMatch(html, /Website \(not verified\)/);
});

test("source choices render as plain rows, with monospace reserved for Details", async () => {
  const html = await renderPicker();
  // RAISE-RULES 3 and server-consent-r3 P2: source choices use plain rows and hairlines.
  assert.match(HOSTED_UI_CSS, /\.hosted-ui-option-source\s*\{[^}]*border-bottom:\s*1px solid var\(--border\)/);
  assert.doesNotMatch(HOSTED_UI_CSS, /\.hosted-ui-option-source\s*\{[^}]*border:\s*1px solid/);
  assert.doesNotMatch(HOSTED_UI_CSS, /\.hosted-ui-option-meta\s*\{[^}]*font-family:\s*var\(--font-mono\)/);
  assert.doesNotMatch(html, /\.hosted-ui-option-preview\s*\{[^}]*font-family:\s*var\(--font-mono\)/);
});

test("the duration control renders as a row of chips over a real radio group", async () => {
  const html = await renderPicker();
  // Chips like the console, but still radios: no-script use and accessibility keep the group.
  assert.match(html, /\.hosted-ui-picker-duration \.hosted-ui-access-mode \{[^}]*display: flex;[^}]*flex-wrap: wrap;/);
  assert.match(html, /\.hosted-ui-picker-duration \.hosted-ui-access-mode-option \{[^}]*border-radius: 999px;/);
  assert.match(html, /\.hosted-ui-access-mode-option:has\(input:checked\)/);
  assert.match(html, /\.hosted-ui-access-mode-option:has\(input:focus-visible\)/);
  assert.equal((html.match(/<input type="radio" name="grant_duration"/g) ?? []).length, 5);
  // An opened chooser row gives the count alone: the type preview hides while open.
  assert.match(html, /\.hosted-ui-option-source\[open\] \.hosted-ui-option-preview \{\s*display: none;/);
  // The account name comes before its count and preview. Choose data is a separate, keyboard-accessible control.
  const row = html.match(/<summary[^>]*data-approval-source-head[^>]*>[\s\S]*?<\/summary>/)?.[0];
  assert.ok(row, "the source has a labelled row");
  assert.match(row, /hosted-ui-option-title[\s\S]*data-hosted-mcp-type-count[\s\S]*data-approval-type-preview/);
  assert.match(row, /role="button" tabindex="0"[^>]*data-hosted-mcp-disclosure/);
  assert.match(row, />Choose data<\/span>/);
});

// ── The H1 names the requester and the verb; the URL is not headline material ──

test("H1 uses the resolved display name, never the client_id URL", async () => {
  const html = await renderPicker(makeCaps(), { client: CIMD_CLIENT_SELF_DESCRIBED });
  // spec-core.md:673 requires the resolved display name when it is available,
  // and makes client_id the fallback for when it is not. ChatGPT's metadata
  // document carries `"client_name": "ChatGPT"`, so headlining
  // `https://chatgpt.com` was showing the fallback while holding the answer.
  assert.match(html, /<h1[^>]*><bdi>ChatGPT<\/bdi> wants to read data from 4 data sources<\/h1>/, "H1 is the name plus the verb");
  assert.equal(
    /<h1[^>]*>[^<]*https:\/\//.test(html),
    false,
    "no URL in the headline — the domain does its anti-phishing job in the identity block, quietly"
  );
  // The domain is still shown, as its own quiet line, and the trust status
  // sits with it so a resolved name is never presented as more than it is.
  assert.match(html, /hosted-ui-client-identity-domain[^>]*><bdi>chatgpt\.com<\/bdi></, "the domain remains available in Details");
  // server-consent.md item 1: verified apps show only the tone-colored word.
  assert.match(
    html,
    /<p[^>]*data-approval-claim[^>]*><bdi><bdi data-approval-claimed-name>ChatGPT<\/bdi> · verified at chatgpt\.com<\/bdi><\/p>/,
    "the trust line is concise and visually marked"
  );
  // The claim never widens past domain control. "Verified app" would be the
  // more flattering phrasing and the more dangerous one.
  assert.equal(html.includes("Verified app"), false, "domain control is not an endorsement of the application");
  assert.equal(
    html.includes("Unverified app"),
    false,
    "the unconditional badge is replaced by a fact line — a badge that cannot vary carries no information"
  );
});

test("the picker omits an unregistered callback from the rendered page", async () => {
  const html = await renderHostedMcpSourceSelection(
    "owner_local",
    { ...AUTHORIZE_QUERY, redirect_uri: "https://other.example.test/callback" },
    "csrf-token",
    "PDPP",
    makeCaps(),
    ui,
    { client: PREREGISTERED_CLIENT, registeredRedirectUris: [AUTHORIZE_QUERY.redirect_uri] }
  );
  assert.equal(html.includes("other.example.test"), false);
});

test("H1 names no app for a client with no distinct origin identity", async () => {
  // Pre-registered/public clients have no verifiable origin distinct from
  // their registered display name — `titleName` IS the client-authored name.
  const html = await renderPicker(makeCaps(), { client: PREREGISTERED_CLIENT });
  // A name the client gave about itself, with nothing verified, is not the headline: it is under Who is asking.
  assert.match(html, /<h1[^>]*>An app wants to read data from 4 data sources<\/h1>/, "H1 names no unverified app");
  assert.match(html, /Says it is <bdi data-approval-claimed-name>Demo App<\/bdi>\./);
});

test("the approval surface follows the console wording and order", async () => {
  const html = await renderPicker(makeCaps(), {
    client: {
      ...CIMD_CLIENT_SELF_DESCRIBED,
      client_display: {
        name: "ChatGPT",
        policy_uri: "https://chatgpt.com/privacy",
        tos_uri: "https://chatgpt.com/terms",
      },
    },
  });
  const titleIndex = html.indexOf("<h1><bdi>ChatGPT</bdi> wants to read data from 4 data sources</h1>");
  const trustIndex = html.indexOf('<bdi data-approval-claimed-name>ChatGPT</bdi> · verified at chatgpt.com');
  const sourceIndex = html.indexOf(`>${approvalLabels.read}</h2>`);
  const allowIndex = html.indexOf('name="decision" value="allow"');
  const refuseIndex = html.indexOf('name="decision" value="cancel"');
  const privacyIndex = html.indexOf("Privacy policy");
  const termsIndex = html.indexOf("Terms of service");

  assert.ok(titleIndex >= 0 && titleIndex < trustIndex, "title comes before trust");
  assert.ok(trustIndex < sourceIndex, "trust comes before the source choices");
  assert.ok(sourceIndex < allowIndex && allowIndex < refuseIndex, "source choices come before Allow and Don't allow");
  // The decision buttons are pinned under the scrolling page, so the app's links end the page above them.
  assert.ok(sourceIndex < privacyIndex && privacyIndex < termsIndex, "policy links follow the source choices");
  const decisionText = html.slice(0, allowIndex).replace(/<details\b[^>]*>[\s\S]*?<\/details>/gi, " ").replace(/<[^>]+>/g, " ");
  for (const fact of [approvalLabels.identity, approvalLabels.read, approvalLabels.duration, approvalCopies("ChatGPT")]) {
    assert.ok(decisionText.includes(fact), fact);
  }

  const visible = html
    .replace(/<(?:style|script)\b[\s\S]*?<\/(?:style|script)>/gi, " ")
    .replace(/<ul\b[^>]* hidden>[\s\S]*?<\/ul>/gi, " ")
    .replace(/<details\b[^>]*>[\s\S]*?<\/details>/gi, " ")
    .replace(/<[^>]+>/g, " ");
  assert.doesNotMatch(
    visible,
    /\b(?:grant|scope|stream|token|oauth|pkce|par|request_uri|data types?)\b/i,
    "technical terms stay inside Details or machine-only form fields"
  );
});

test("the metadata-document URL never reaches the owner surface", async () => {
  const html = await renderPicker(makeCaps(), { client: CIMD_CLIENT_SELF_DESCRIBED });
  // A client_id with a `token_endpoint_auth_method` query parameter is debug
  // output: it means something to an engineer inspecting a registration and
  // nothing to the person deciding whether to share their bank transactions.
  assert.equal(html.includes("Metadata document"), false, "no metadata-document row on the consent surface");
  assert.equal(
    html.includes("token_endpoint_auth_method"),
    false,
    "no auth-method query parameter rendered to the owner"
  );
});

// ── FIX 3: source-kind summary — uniform vs. mixed ────────────────────────────

test("a uniform source kind is not rendered at all — it carries no bits for the owner", async () => {
  const html = await renderPicker();
  // `source.kind` is real protocol (source-kinds:731-743) but its audience is
  // the CLIENT, which reads it as a trust expectation about declaration
  // provenance. To the owner, "connector" answers a question nobody asked —
  // and because every row resolved to the same kind, it consumed a badge slot
  // on all 27 rows while distinguishing nothing. It stays in the grant and
  // the audit record.
  assert.equal(html.includes("All sources below are"), false, "no uniform-kind summary line");
  assert.equal(html.includes("hosted-ui-option-source-kind-badge"), false, "no per-row connector badge");
  assert.equal(/>connector</.test(html), false, 'the raw enum never renders as owner-facing copy');
});

test("mixed source kinds across rows fall back to a full per-row line, no false summary", async () => {
  const caps = makeCaps({
    getConnectorManifest: async (connectorId: string) => {
      const base = MANIFESTS[connectorId];
      if (!base) {
        return null;
      }
      // GitHub resolves to provider_native, Spotify stays connector — a real
      // mixed-kind picker (rare, but the summary must not lie about it).
      const kind = connectorId === GITHUB_ID ? "provider_native" : "connector";
      return { ...base, source_declaration: { source: { id: connectorId, kind } } };
    },
  });
  const html = await renderPicker(caps);
  assert.equal(
    html.includes("All sources below are"),
    false,
    "mixed kinds must not render a uniform summary line that would misstate one of the kinds"
  );
  // When provenance genuinely differs between rows, the difference IS worth
  // surfacing — but worded as a consequence for the owner, never as the raw
  // enum.
  assert.match(html, /Read directly from this source/, "the connector-backed row names its consequence");
  assert.match(html, /Read from data you imported/, "the provider-native row names its consequence");
  assert.equal(/>provider_native</.test(html), false, "the raw enum never reaches the owner surface");
});

// ── FIX 4: grant expiry is stated, tied to the access-mode control ───────────

test("picker asks how long as one list, with the same four words as the console", async () => {
  const html = await renderPicker();
  assert.match(html, /data-hosted-mcp-grant-duration/, "picker must offer one duration control");
  assert.doesNotMatch(html, /When this access ends|Access duration|Ongoing access|No end date/);
  // The labels come from the shared approval words, in this order.
  const labels = Array.from(html.matchAll(/name="grant_duration" value="[^"]+"[^>]*\/>\s*<span class="hosted-ui-access-mode-body">\s*<span class="hosted-ui-access-mode-label"><bdi>([^<]+)<\/bdi>/g)).map((match) => match[1]);
  assert.deepEqual(labels, [
    approvalDurationChoiceLabels["24h"],
    approvalDurationChoiceLabels["90d"],
    approvalDurationChoiceLabels["1y"],
    approvalDurationChoiceLabels.never,
    approvalDurationChoiceLabels.custom,
  ]);
  assert.deepEqual(labels, ["24 hours", "90 days", "1 year", "Until I remove it", "Pick a date"]);
  // The default is bounded, so a forgotten grant closes by itself.
  assert.match(html, /name="grant_duration" value="90d"[^>]*checked \/>/);
  assert.equal((html.match(/<input type="radio" name="grant_duration"[^>]*checked/g) ?? []).length, 1);
  // The 24 hours is the grant's real length, so it is read off the length the server issues, not typed again.
  assert.equal(labels[0], `${HOSTED_SINGLE_USE_TTL_MS / 3_600_000} hours`);
  for (const [choice, durationMs] of [["24h", HOSTED_SINGLE_USE_TTL_MS], ["90d", 90 * 86_400_000], ["1y", 365 * 86_400_000], ["never", ""]] as const) {
    assert.match(html, new RegExp(`name="grant_duration" value="${choice}"[^>]*data-duration-ms="${durationMs}"`), `${choice} uses its issued duration`);
  }
  // The choice stands alone: no extra line under it about what the app can or cannot do after 24 hours.
  assert.doesNotMatch(html.replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, " "), /has to ask again|can read for up to|renew/i);
  const durationIndex = html.indexOf('id="picker-duration-heading"');
  const controlIndex = html.indexOf("data-hosted-mcp-grant-duration");
  const sourceSelectionIndex = html.indexOf('aria-label="Data sources"');
  const decisionBarIndex = html.indexOf("data-approval-bar=");
  assert.ok(durationIndex >= 0 && durationIndex < controlIndex, "the heading names the list");
  // The sentence under the lengths ("Until Mar 3, 2027.") is the person's own date, so the page's script writes
  // it; the markup holds an empty, hidden place for it, never a date of the server's.
  assert.match(html, /<p data-hosted-approval-duration hidden><\/p>/);
  assert.ok(controlIndex < sourceSelectionIndex, "the duration control precedes the source choices");
  assert.ok(sourceSelectionIndex < decisionBarIndex, "the decision bar follows the source choices");
});

test("the bar is pinned while it takes at most a third of the window", () => {
  // A 420px window: a third is 140px.
  assert.equal(approvalBarPinned(139, 420), true, "just under a third");
  assert.equal(approvalBarPinned(140, 420), true, "exactly a third");
  assert.equal(approvalBarPinned(141, 420), false, "just over a third");
  // The cases the scenes draw: 390x420 pins the 132px bar; 195x210 (200% zoom) does not.
  assert.equal(approvalBarPinned(132, 420), true);
  assert.equal(approvalBarPinned(132, 210), false);
  assert.equal(approvalBarPinned(132, 396), true);
  assert.equal(approvalBarPinned(132, 395), false);
});

test("the page's script asks the same question as the console, and gets the same answers", async () => {
  const html = await renderPicker();
  const inlined = /function approvalBarPinned\([^)]*\)\s*\{[^}]*\}/u.exec(html)?.[0];
  assert.ok(inlined, "the page's script carries the shared function");
  const inPage = new Function(`return ${inlined}`)() as typeof approvalBarPinned;
  for (let viewport = 100; viewport <= 1200; viewport += 7) {
    for (let region = 0; region <= 500; region += 3) {
      assert.equal(inPage(region, viewport), approvalBarPinned(region, viewport), `${region}px in ${viewport}px`);
    }
  }
  // The console imports that function; it does not carry a rule of its own.
  const { readFileSync } = await import("node:fs");
  const consoleSource = readFileSync(new URL("../../apps/console/src/components/consent-screen/consent-screen-client.tsx", import.meta.url), "utf8");
  assert.match(consoleSource, /approvalBarPinned\(/u);
  assert.doesNotMatch(consoleSource, /innerHeight\s*\/\s*3|\*\s*3\s*<=/u);
});

/** What a person reads on the page: markup, scripts and styles gone, and the folded technical details left out. */
function readableText(html: string): string {
  return html
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/g, " ")
    .replace(/<details class="hosted-ui-details">[\s\S]*?<\/details>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
}

test("no word on the picker says the grant is one use, single use or one time", async () => {
  // The reader of the guard itself: it must see the words it forbids.
  assert.match(readableText("<p>For one use only. Single use. One-time.</p>"), /one use.*single use.*one-time/i);
  for (const options of [{}, { client: CIMD_CLIENT_SELF_DESCRIBED }]) {
    const text = readableText(await renderPicker(makeCaps(), options));
    assert.doesNotMatch(text, /one[- ]use|single[- ]use|one[- ]time/i);
  }
});

// ── FIX 5: resolved fields and time range are stated ──────────────────────────

test("picker keeps the field and date controls beside their type", async () => {
  const html = await renderPicker();
  // server-consent.md item 2: this technical explanation stays in Details.
  assert.match(
    html,
    /<details class="hosted-ui-details" data-approval-foot="technical"><summary>Technical details<\/summary>[\s\S]*Each type of data you check is shared in full unless you narrow it\./,
    "picker states the resolved field/time-range scope in Details"
  );
  assert.match(html, /data-hosted-mcp-stream-checkbox[\s\S]*?data-hosted-mcp-stream-scope/);
  // The old wording asserted an absence the server no longer has.
  assert.equal(html.includes("with no date limit"), false, "the unbuilt-feature phrasing must not survive");
});

// ── One eyebrow per register change, not one per block ───────────────────────

test("the server-authored register announces itself once, not once per fact", async () => {
  // The owner read "Your server describes" twice in a row — heading purpose,
  // then heading retention, two facts of one category. spec-core.md:716
  // requires the three authorship classes stay DISTINCT; it does not require
  // a printed banner over every group, and repeating the label per block is
  // what turned a trust model into the visual noise that made this page read
  // as a debug dump.
  const html = await renderPicker(makeCaps(), { client: CIMD_CLIENT_SELF_DESCRIBED });
  const eyebrows = [...html.matchAll(/hosted-ui-authorship-eyebrow[^>]*>([^<]+)</g)].map((m) => (m[1] ?? "").trim());
  const counts = new Map<string, number>();
  for (const label of eyebrows) {
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  for (const [label, n] of counts) {
    assert.equal(n, 1, `"${label}" must head its register once, not ${n} times`);
  }

  // Retention still renders; the picker's default purpose does not (see FIX 2).
  assert.match(html, /ChatGPT did not say how long it keeps the data it receives/, "retention survives");
});

// ── The empty picker must not be a dead end ──────────────────────────────────

test("an owner with nothing connected gets a way out, with or without a console link", async () => {
  const emptyCaps = makeCaps({ listRegisteredConnectorIds: async () => [] });

  // Without a resolvable console URL the page still refuses cleanly: an owner
  // who cannot proceed must always be able to tell the client no, rather than
  // abandoning the tab and leaving it with no response at all.
  const bare = await renderPicker(emptyCaps);
  assert.match(bare, /value="cancel"/, "the empty picker always offers a refusal");
  assert.deepEqual(
    [...bare.matchAll(/<a\s[^>]*href="([^"]*)"/gu)].map((match) => match[1]),
    ["/"],
    "no link is invented when the route resolved no URL: only Home, as the expired request page offers"
  );

  // With one, it points somewhere the owner can actually act.
  const linked = await renderPicker(emptyCaps, { connectionsUrl: "https://console.example/connections" });
  assert.match(
    linked,
    /<a[^>]*href="https:\/\/console\.example\/connections"[^>]*>/,
    "the empty picker links to the console when the route supplies a URL"
  );
  assert.match(linked, /value="cancel"/, "the refusal survives alongside the link");
});

// ── The connector key is a protocol identifier, not owner copy ───────────────

test("a source row's count line says ticked of offered, never the connector key", async () => {
  // The row meta printed "2 data types · spotify" — the registry connector
  // key, appended whenever it differed from the display label. It is a
  // protocol identifier: it answers nothing the owner asked, and on a screen
  // that has already had the metadata-document URL and the `connector` badge
  // removed for exactly this reason, it is the same defect wearing a shorter
  // string. It stays in the form value and the audit record.
  // The key only used to render when it DIFFERED from the display label, so
  // the default fixture (where "Spotify" matches `spotify`) never exposed it.
  // Use a fixture whose display names and registry keys genuinely differ —
  // which is the normal case on a real deployment ("Chase" / `chase-bank`).
  const html = await renderPicker(makeWideCaps(3));
  const metas = [...html.matchAll(/<span class="hosted-ui-option-meta"[^>]*><bdi>([^<]*)<\/bdi><\/span>/g)].map((m) =>
    (m[1] ?? "").trim()
  );
  assert.ok(metas.length >= 2, "fixture must render source meta lines");
  for (const meta of metas) {
    // server-consent.md item 2: labels count types of data in plain words.
    assert.match(meta, /^\d+ of \d+ types? of data$/, `the count must say ticked of offered alone, got: ${meta}`);
  }
  assert.equal(/·\s*src\d/.test(html), false, "the registry connector key must not reach the owner surface");
});

// ── Structural well-formedness ───────────────────────────────────────────────

test("every source row emits a closed <details> tag with its summary inside it", async () => {
  // A regression this suite could not otherwise see: adding an attribute to
  // the <details> open tag dropped its closing `>`, so the summary, the
  // checkbox and the disclosure were all swallowed into the tag and the
  // chevron rendered invisible. Every string assertion still passed, because
  // substring matching cannot tell well-formed markup from a tag that never
  // closed. Assert the structure, not the strings.
  const html = await renderPicker();
  // Scope to the source rows: the behavior script's own comments mention
  // `<details>` in prose, and a document-wide scan would count those.
  const openTags = [...html.matchAll(/<details class="hosted-ui-option-source"[^>]*?>/g)].map((m) => m[0]);
  assert.ok(openTags.length >= 2, "fixture must render at least two source rows");
  const markup = html.split("<script>")[0] ?? html;
  const detailTags = [...markup.matchAll(/<details\b[^>]*>|<\/details>/g)].map((match) => match[0]);
  const stack: string[] = [];
  let closedSourceCount = 0;
  for (const tag of detailTags) {
    if (tag.startsWith("</")) {
      const openTag = stack.pop();
      assert.ok(openTag, "every <details> close must have an open tag");
      if (openTag.includes("hosted-ui-option-source")) closedSourceCount += 1;
    } else {
      stack.push(tag);
    }
  }
  assert.equal(stack.length, 0, "every <details> must be closed exactly once");
  assert.equal(closedSourceCount, openTags.length, "every source <details> must be closed exactly once");

  // An unterminated open tag swallows the element that follows it, so the
  // next `<` lands inside the tag. That is the exact signature of the bug.
  for (const tag of openTags) {
    assert.equal(
      tag.slice(1).includes("<"),
      false,
      `a <details> open tag must terminate before the next element: ${tag.slice(0, 120)}`
    );
  }
  // Each open tag must be immediately followed by its summary, not by
  // whatever the malformed tag happened to absorb.
  assert.equal(
    [...html.matchAll(/<details class="hosted-ui-option-source"[^>]*?>\s*<summary\b/g)].length,
    openTags.length,
    "each source <details> must be followed by its <summary>"
  );
});

// ── List reduction: filter above the threshold, one live decision summary ────

/** Builds a caps fixture with `count` distinct connectors, each with 2 streams. */
function makeWideCaps(count: number, brand?: { background_color: string }): ConsentPickerCapabilities {
  const ids = Array.from({ length: count }, (_, i) => `https://registry.pdpp.dev/connectors/src${i}`);
  const manifests: Record<string, FixtureManifest> = {};
  const bindings: Record<string, FixtureBinding[]> = {};
  for (const [i, id] of ids.entries()) {
    manifests[id] = {
      ...(brand ? { brand } : {}),
      display_name: `Source ${i}`,
      source_declaration: { source: { id, kind: "connector" } },
      streams: [
        { description: "Records you saved", name: "records" },
        { description: null, name: "activity" },
      ],
    };
    bindings[id] = [{ _display: `Account ${i}`, connectorInstanceId: `cin_${i}` }];
  }
  return makeCaps({
    getConnectorManifest: async (connectorId: string) => manifests[connectorId] ?? null,
    listActiveBindingsForGrant: async ({ connectorId }: { connectorId: string }) => bindings[connectorId] ?? [],
    listRegisteredConnectorIds: async () => ids,
  });
}

test("a long source list gets a filter; a short one does not", async () => {
  // A filter on three rows is chrome that costs a control and buys nothing;
  // on a real deployment's 27 collapsed sources spanning a very long scroll,
  // it is the difference between finding Chase and giving up. The threshold
  // is where scanning stops being viable, not a round number for its own sake.
  // Assert on the rendered CONTROL, not the string: the behavior script
  // references the filter's hook unconditionally, so a substring check would
  // pass vacuously on both.
  const filterControl = /<input[^>]*data-hosted-mcp-filter[^>]*>/;

  const short = await renderPicker(makeWideCaps(4));
  assert.doesNotMatch(short, filterControl, "a list short enough to scan must not carry a filter control");

  const long = await renderPicker(makeWideCaps(12));
  assert.match(long, filterControl, "a long list must offer a filter");
  assert.match(long, /type="search"/, "the filter is a search input, not a text box");
});

test("the filter names what it searches, and is not a form field", async () => {
  const html = await renderPicker(makeWideCaps(12));
  const tag = /<input[^>]*data-hosted-mcp-filter[^>]*>/.exec(html);
  assert.ok(tag, "filter input must render");
  // It must never post: this form's field set IS the grant. A stray `name`
  // would put the owner's search string into the authorization request.
  assert.equal(/\sname=/.test(tag[0]), false, "the filter must carry no name — it is not part of the decision");
  assert.match(tag[0], new RegExp(`aria-label="${approvalSourceWords.find}"`), "the filter is labelled for screen readers");
  assert.match(tag[0], new RegExp(`placeholder="${approvalSourceWords.find}"`), "the empty field says what it searches");
});

test("the hosted picker passes a branded letter tile to the shared theme styles", async () => {
  const html = await renderPicker(makeWideCaps(1, { background_color: "#222222" }));
  assert.match(html, /pdpp-connector-icon--letter[^>]*style="--connector-letter-brand:#222222">S<\/span>/);
});

test("the hosted picker uses a bundled glyph when a declared mark is unavailable as a file", async () => {
  const caps = makeCaps({
    getConnectorManifest: async id => {
      const manifest = MANIFESTS[id];
      return id === SPOTIFY_ID && manifest ? { ...manifest, brand: { icon: "missing.svg" } } : manifest ?? null;
    },
  });
  const html = await renderPicker(caps);
  const row = [...html.matchAll(/<summary[^>]*data-approval-source-head[^>]*>[\s\S]*?<\/summary>/g)]
    .find(match => match[0].includes("<bdi>Spotify</bdi>"))?.[0];
  assert.ok(row, "the Spotify account is offered");
  assert.match(row, /hosted-ui-consent-source-glyph[^>]*><svg[\s\S]*?<\/svg>/);
});

test("the picker lists data types with their checkboxes", async () => {
  const html = await renderPicker();
  assert.match(html, /data-hosted-mcp-stream-checkbox/);
  assert.doesNotMatch(html, /<h2[^>]*>Types of data<\/h2>/);
});

test("consent source names resolve from their single connection id and fall back safely", async () => {
  const pending = {
    batch: true,
    cards: [
      {
        index: 0,
        source: { id: SPOTIFY_ID },
        resolvedStreams: [
          { name: "saved_tracks", instance_ids: ["cin_spotify_1"] },
          { name: "top_artists", instance_ids: ["cin_spotify_1"] },
        ],
      },
      {
        index: 1,
        source: { id: GITHUB_ID },
        resolvedStreams: [
          { name: "repositories", instance_ids: ["one"] },
          { name: "issues", instance_ids: ["two"] },
        ],
      },
      { index: 2, source: { id: GITHUB_ID }, resolvedStreams: [{ name: "issues" }] },
    ],
    request: {},
  } as Parameters<typeof resolvePendingSourceNames>[0];
  const seen: Array<{ connectorId: string; connectionId: string | null }> = [];
  const names = await resolvePendingSourceNames(pending, async (source) => {
    seen.push(source);
    return source.connectorId === SPOTIFY_ID && source.connectionId === "cin_spotify_1" ? "Spotify · Personal listening" : "GitHub";
  }, "owner_local");
  assert.deepEqual(seen, [
    { consentSourceName: SPOTIFY_ID, connectorId: SPOTIFY_ID, connectionId: "cin_spotify_1", matchSourceDeclaration: true, sourceKind: null },
    { consentSourceName: GITHUB_ID, connectorId: GITHUB_ID, connectionId: null, matchSourceDeclaration: true, sourceKind: null },
    { consentSourceName: GITHUB_ID, connectorId: GITHUB_ID, connectionId: null, matchSourceDeclaration: true, sourceKind: null },
  ]);
  assert.deepEqual(names, ["Spotify · Personal listening", "GitHub", "GitHub"]);

  const reviewedPending = {
    review: {
      sources: [{
        source: { id: SPOTIFY_ID },
        resolved_streams: [{ name: "saved_tracks", instance_ids: ["cin_spotify_1"] }],
      }],
      version: "reference.batch-approval-review.v1",
    },
    request: {},
  } as Parameters<typeof resolvePendingSourceNames>[0];
  assert.deepEqual(
    await resolvePendingSourceNames(reviewedPending, async ({ connectorId, connectionId }) =>
      connectorId === SPOTIFY_ID && connectionId === "cin_spotify_1" ? "Spotify · Personal listening" : null,
    "owner_local"),
    ["Spotify · Personal listening"]
  );

  const rawLookup = createConsentSourceNameLookup(makeCaps());
  const lookup = (source: Parameters<typeof rawLookup>[0]) => rawLookup(source, "owner_local");
  const known = await lookup({ connectorId: SPOTIFY_ID, connectionId: "cin_spotify_1" });
  assert.equal(typeof known === "object" && known?.name, "Spotify · Personal listening");
  assert.equal(typeof known === "object" && known?.accountLabel, "Personal listening");
  assert.equal(typeof known === "object" && known?.icon?.kind, "inline_svg");
  const unnamed = await lookup({ connectorId: SPOTIFY_ID, connectionId: "unknown" });
  assert.equal(typeof unnamed === "object" && unnamed?.name, "Spotify");
  assert.equal(await lookup({ connectorId: "unknown-connector", connectionId: null }), null);
});

test("batch consent renders both source names and keeps unresolved sources neutral", () => {
  const pending = {
    batch: true,
    cards: [
      { index: 0, source: { id: SPOTIFY_ID }, resolvedStreams: [{ name: "saved_tracks", instance_ids: ["cin_spotify_1"] }] },
      { index: 1, source: { id: GITHUB_ID }, resolvedStreams: [{ name: "repositories", instance_ids: ["cin_github_url"] }] },
    ],
    request: { client: PREREGISTERED_CLIENT },
  } as Parameters<typeof renderPendingGrantConsentHtml>[0];
  const html = renderPendingGrantConsentHtml(pending, "request-uri", "csrf", "_csrf", "PDPP", ui, ["Spotify · Personal listening", null]);
  assert.match(html, /Spotify · Personal listening/);
  assert.match(html, /<h1[^>]*>An app wants to read your data<\/h1>/);
  assert.doesNotMatch(html, /data-approval-source-count/, "the count stands once, in the foot, not above the rows");
  assert.match(html, /data-approval-summary><bdi>2 data sources/);
  assert.match(html, /github/i);
});

test("consent names do not change hidden form fields or the approval review artifact", () => {
  const review = {
    approved_source_indexes: [0],
    access_mode: "one_time",
    client: { client_id: "example-client", registration_mode: "pre_registered" },
    expires_at: null,
    parent_package_id: null,
    source_narrowing: {},
    sources: [{
      access_mode: "one_time",
      client_claims: null,
      index: 0,
      purpose_code: "data_access",
      purpose_description: null,
      resolved_streams: [{ name: "saved_tracks", instance_ids: ["cin_spotify_1"], fields: [] }],
      retention: null,
      selection_preset: null,
      source: { id: SPOTIFY_ID, kind: "connector" },
      source_declaration: { digest: "source-digest", version: "v1" },
    }],
    subject: { id: "owner_local" },
    version: "reference.batch-approval-review.v1",
  };
  const pending = {
    batch: true,
    cards: [],
    review,
    reviewRevision: "review-revision",
    request: { client: PREREGISTERED_CLIENT },
  } as Parameters<typeof renderPendingGrantConsentHtml>[0];
  const unnamed = renderPendingGrantConsentHtml(pending, "request-uri", "csrf", "_csrf", "PDPP", ui);
  const named = renderPendingGrantConsentHtml(pending, "request-uri", "csrf", "_csrf", "PDPP", ui, ["Spotify · Personal listening"]);
  const hiddenFields = (html: string) => [...html.matchAll(/<input type="hidden"[^>]*\/>/g)].map(([field]) => field);

  assert.match(named, /Spotify (?:· Personal listening|\(Personal listening\))/);
  assert.match(unnamed, /Data source 1/);
  assert.deepEqual(hiddenFields(named), hiddenFields(unnamed));
  assert.equal(JSON.stringify(pending.review), JSON.stringify(review));
});

test("single consent names its source and uses neutral wording when unresolved", () => {
  const pending = {
    request: {
      client: PREREGISTERED_CLIENT,
      selection: { streams: [{ name: "saved_tracks", instance_ids: ["cin_spotify_1"] }] },
      source_binding: { id: SPOTIFY_ID, kind: "connector" },
    },
  } as Parameters<typeof renderPendingGrantConsentHtml>[0];
  const unnamed = renderPendingGrantConsentHtml(pending, "request-uri", null, "_csrf", "PDPP", ui);
  const named = renderPendingGrantConsentHtml(pending, "request-uri", null, "_csrf", "PDPP", ui, ["Spotify · Personal listening"]);

  assert.match(named, /Spotify (?:· Personal listening|\(Personal listening\))/);
  // message-order-3 forbids a placeholder source row.
  assert.doesNotMatch(unnamed, /this data source/);
});

test("consent names leave every form, action, method, field name and posted value unchanged on all four screens", () => {
  // Real hosted-UI renderers, so the hidden fields of Allow / Don't allow rows are in the HTML.
  const realUi: ConsentUiRenderer = {
    escapeHtml,
    renderActionRow,
    renderHostedDocument,
    renderKeyValueList,
    renderPageIntro,
    // Result pages are not part of these screens; only the tone's string type differs.
    renderResultState: (opts) => renderResultState(opts as Parameters<typeof renderResultState>[0]),
    renderSurface,
  };
  const attr = (tag: string, name: string) => tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1] ?? null;
  const formContract = (html: string) =>
    [...html.matchAll(/<(form|input|button|select|textarea|option)\b[^>]*>/g)].map(([tag, kind]) =>
      [kind, ...["action", "method", "name", "value", "type", "form", "formaction", "formmethod", "required", "checked"].map((n) => `${n}=${attr(tag, n)}`)].join(" ")
    );
  const reviewedSource = {
    access_mode: "one_time",
    client_claims: null,
    index: 0,
    purpose_code: "data_access",
    purpose_description: null,
    resolved_streams: [{ name: "saved_tracks", instance_ids: ["cin_spotify_1"], fields: [] }],
    retention: null,
    selection_preset: null,
    source: { id: SPOTIFY_ID, kind: "connector" },
    source_declaration: { digest: "source-digest", version: "v1" },
  };
  const screens = {
    batch: {
      batch: true,
      cards: [
        { index: 0, source: { id: SPOTIFY_ID }, resolvedStreams: [{ name: "saved_tracks", instance_ids: ["cin_spotify_1"] }] },
        { index: 1, source: { id: GITHUB_ID }, resolvedStreams: [{ name: "repositories", instance_ids: ["cin_github_url"] }] },
      ],
      request: { client: PREREGISTERED_CLIENT },
    },
    reviewedBatch: {
      batch: true,
      cards: [],
      review: {
        access_mode: "one_time",
        approved_source_indexes: [0],
        client: { client_id: "client_demo", registration_mode: "pre_registered" },
        expires_at: null,
        parent_package_id: null,
        source_narrowing: {},
        sources: [reviewedSource],
        subject: { id: "owner_local" },
        version: "reference.batch-approval-review.v1",
      },
      reviewRevision: "review-revision",
      request: { client: PREREGISTERED_CLIENT },
    },
    single: {
      request: {
        client: PREREGISTERED_CLIENT,
        selection: { streams: [{ name: "saved_tracks", instance_ids: ["cin_spotify_1"] }] },
        source_binding: { id: SPOTIFY_ID, kind: "connector" },
      },
    },
    reviewedSingle: {
      review: {
        ...reviewedSource,
        ai_training_consented: null,
        client: { client_id: "client_demo", registration_mode: "pre_registered" },
        expires_at: null,
        subject: { id: "owner_local" },
        version: "reference.approval-review.v1",
      },
      reviewRevision: "review-revision",
      request: {
        client: PREREGISTERED_CLIENT,
        selection: { streams: [{ name: "saved_tracks", instance_ids: ["cin_spotify_1"] }] },
        source_binding: { id: SPOTIFY_ID, kind: "connector" },
      },
    },
  };
  for (const [screen, fixture] of Object.entries(screens)) {
    const pending = fixture as unknown as Parameters<typeof renderPendingGrantConsentHtml>[0];
    const before = JSON.stringify(pending);
    const unnamed = renderPendingGrantConsentHtml(pending, "request-uri", "csrf", "_csrf", "PDPP", realUi);
    const named = renderPendingGrantConsentHtml(pending, "request-uri", "csrf", "_csrf", "PDPP", realUi, [
      "Spotify · Personal listening",
      "GitHub · Work",
    ]);
    assert.match(named, /Spotify (?:· Personal listening|\(Personal listening\))/, `${screen}: the name is shown`);
    assert.ok(formContract(unnamed).some((line) => line.includes("name=_csrf")), `${screen}: the contract sees hidden fields`);
    assert.deepEqual(formContract(named), formContract(unnamed), `${screen}: form contract unchanged`);
    assert.equal(JSON.stringify(pending), before, `${screen}: the pending request and its review stay untouched`);
  }
});

test("N3 hosted HTML displays the shared held-data disclosure",async()=>{
 const html=await renderPicker();
 for(const sentence of ["Removing access stops new reads", "services working on its behalf", "at least once a day", "no maximum delay", "not running", "for good", "derives", "backups", "decline", "not instant physical deletion"]) assert.ok(html.includes(sentence),sentence);
});
test("N6 declaration field text wins and language maps fall back without guessing", async()=>{
 const manifest={display_name:"Spotify",source_declaration:{source:{id:SPOTIFY_ID,kind:"connector"}},streams:[{name:"saved_tracks",description:"Tracks",selection:{fields:true},consent_time_field:"when",schema:{properties:{id:{type:"string"},when:{type:"string",format:"date-time",title:"Schema date",description:"Schema time"},name:{type:"string",title:"Schema name",description:"Schema name meaning"}},required:["id"]},display:{fields:{id:{label:"Record key",meaning:"A stable identifier for this record"},when:{label:"Owner date",meaning:"the day assigned in your local time"},name:{label:{en:"Do not guess"},meaning:{en:"Do not guess meaning"}}}}}]};
 const caps=makeCaps({listRegisteredConnectorIds:async()=>[SPOTIFY_ID],getConnectorManifest:async()=>manifest});
 const {buildHostedMcpConsentChallengeModel}=await import("../server/routes/as-consent-ui-helpers.ts");
 const m=await buildHostedMcpConsentChallengeModel("test","owner_local",caps,ui,null);
 const stream=m.sources[0]!.streams[0]!;
 assert.equal(stream.fields.find(f=>f.name==="when")?.label,"Owner date");
 assert.equal(stream.fields.find(f=>f.name==="when")?.description,"the day assigned in your local time");
 assert.equal(stream.fields.find(f=>f.name==="name")?.label,"Schema name");
 assert.equal(stream.timeMeaning,"the day assigned in your local time");
 const html=await renderPicker(caps);assert.match(html,/Owner date/);assert.match(html,/Dates use: <bdi data-authorship="manifest">the day assigned in your local time<\/bdi>/);assert.match(html,/Schema name meaning/);assert.match(html,/A stable identifier for this record/);assert.ok(!html.includes("Do not guess"));
});
test("N7 HTML isolates connector and account names",async()=>{
 const html=await renderPicker();assert.match(html,/<bdi>Spotify<\/bdi>/);assert.match(html,/<bdi>Personal listening<\/bdi>/);
});
test("isolating an app named like a CSS class never changes attributes",async()=>{
 const html=await renderHostedMcpSourceSelection("owner_local",AUTHORIZE_QUERY,"csrf-token","PDPP",makeCaps(),{...ui,renderPageIntro},{client:{...CIMD_CLIENT_SELF_DESCRIBED,client_display:{name:"pdpp"}}});
 assert.match(html,/<h1 id="hosted-ui-page-title" class="pdpp-display"><bdi>pdpp<\/bdi> wants to read data from 4 data sources<\/h1>/);
});


test("missing names are explained without attributing fallback IDs to the app", () => {
  const missing = buildConsentClientDisplay({ client_id: "https://app.example/client.json", registration_mode: "client_id_metadata_document" }, ui);
  assert.match(missing.nameNotice ?? "", /did not provide a name/);
  assert.equal(missing.displayName, "https://app.example/client.json");
  assert.equal(missing.selfDescribedName, null);
  assert.deepEqual(missing.clientFacts, []);
  const resolved = buildConsentClientDisplay({ client_id: "operator-app", registration_mode: "pre_registered_public" }, ui, {
    logoHosts: [], trustedClients: [{ client_id: "operator-app", client_name: "Operator-resolved app" }],
  });
  assert.equal(resolved.nameNotice, null);
  assert.equal(resolved.displayName, "Operator-resolved app");
});

test("the page script keeps each row's count and the search words in step with what the person does", async () => {
  const wide = makeWideCaps(12);
  const caps = {
    ...wide,
    listActiveBindingsForGrant: async (args: { connectorId: string; ownerSubjectId?: string }) =>
      args.connectorId.endsWith("/src0")
        ? ["a", "b", "c"].map((name) => ({ _display: `Shared ${name}`, connectorInstanceId: `cin_shared_${name}` }))
        : wide.listActiveBindingsForGrant(args as never),
  } as ConsentPickerCapabilities;
  const html = await renderPicker(caps);
  assert.match(html, /data-hosted-mcp-service-head[^>]*>[\s\S]*?<span class="pdpp-caption">3 data sources<\/span>/, "a service with three data sources is named once");

  type El = {
    checked: boolean;
    dataset: Record<string, string | undefined>;
    hidden: boolean;
    querySelector(selector: string): El | null;
    querySelectorAll(selector: string): El[];
    textContent: string | null;
    value: string;
    dispatchEvent(event: unknown): boolean;
  };
  type Win = { document: { querySelector(selector: string): El | null; querySelectorAll(selector: string): El[]; readyState: string }; Event: new (type: string, options: { bubbles: boolean }) => unknown; addEventListener(type: string, listener: () => void): void; close(): void };
  const { JSDOM } = createRequire(import.meta.url)("jsdom") as { JSDOM: new (html: string, options: { pretendToBeVisual?: boolean; runScripts: string }) => { window: Win } };
  const { window } = new JSDOM(html, { pretendToBeVisual: true, runScripts: "dangerously" });
  try {
    const doc = window.document;
    if (doc.readyState !== "complete") {
      await new Promise<void>((resolve) => window.addEventListener("load", resolve));
    }
    const fire = (el: El, type: string) => el.dispatchEvent(new window.Event(type, { bubbles: true }));
    const countOf = (source: El) => source.querySelector("[data-hosted-mcp-type-count]")?.textContent;
    const [first] = doc.querySelectorAll("[data-hosted-mcp-source]");
    assert.ok(first);
    assert.equal(countOf(first), approvalTypeCount(0, 2));
    const stream = first.querySelectorAll("[data-hosted-mcp-stream-checkbox]")[0];
    assert.ok(stream);
    stream.checked = true;
    fire(stream, "change");
    assert.equal(countOf(first), approvalTypeCount(1, 2), "one ticked of the two offered");
    stream.checked = false;
    fire(stream, "change");
    assert.equal(countOf(first), approvalTypeCount(0, 2));

    const filter = doc.querySelector("[data-hosted-mcp-filter]");
    const matches = doc.querySelector("[data-hosted-mcp-filter-count]");
    const empty = doc.querySelector("[data-hosted-mcp-filter-empty]");
    assert.ok(filter && matches && empty);
    filter.value = "account 5";
    fire(filter, "input");
    assert.equal(matches.textContent, approvalSourceMatches(1, 14));
    assert.equal(doc.querySelector("[data-hosted-mcp-service-head]")?.hidden, true, "a service whose data sources are all filtered out loses its heading");
    filter.value = "zzz";
    fire(filter, "input");
    assert.equal(empty.textContent, `${approvalSourceWords.noMatch.before}zzz${approvalSourceWords.noMatch.after}`);
    filter.value = "";
    fire(filter, "input");
    assert.equal(matches.hidden, true);
    assert.equal(doc.querySelector("[data-hosted-mcp-service-head]")?.hidden, false);
  } finally {
    window.close();
  }
});

test("the date controls say what a date limit leaves out and lets through, before Allow", async () => {
  const caps = makeCaps({
    getConnectorManifest: () => Promise.resolve({
      display_name: "Notes",
      source_declaration: {
        source: { id: SPOTIFY_ID, kind: "connector" },
        streams: [{ consent_time_content_may_exceed: true, name: "notes" }, { name: "links" }],
      },
      streams: [
        { consent_time_field: "written_at", name: "notes", schema: { properties: { id: {}, written_at: { format: "date-time", type: "string" } }, required: ["id"] }, selection: { fields: true } },
        { name: "links", schema: { properties: { id: {} }, required: ["id"] }, selection: { fields: true } },
      ],
    }),
    listActiveBindingsForGrant: () => Promise.resolve(BINDINGS[SPOTIFY_ID] ?? []),
    listRegisteredConnectorIds: () => Promise.resolve([SPOTIFY_ID]),
  });
  const html = await renderPicker(caps);
  const lines = [...html.matchAll(/data-approval-date-fact(="ongoing")?>([^<]+)</g)].map(([, ongoing, text]) => [text, Boolean(ongoing)]);
  // Once, for the one type that has a date. The page hides the last two for the 24-hour choice.
  assert.deepEqual(lines, [
    ["Records without a date are not included.", false],
    ["Some of these records can contain data from outside these dates.", false],
    ["Without an end date, new records are included as they arrive.", true],
    ["The app can see when a record leaves these dates because its own date changed.", true],
  ]);
  assert.match(html, /If you set a date:<\/p><p [^>]*data-approval-date-fact/);
  assert.ok(html.lastIndexOf("data-approval-date-fact") < html.indexOf('name="decision" value="allow"'));
  assert.match(html, /body:has\(input\[data-access-mode="single_use"\]:checked\) \[data-approval-date-fact="ongoing"\]/);
});

test("the picker says that an app without renewal must ask again, and nothing for one that can renew", async () => {
  const note = "This app cannot renew its access by itself. After a year at the latest, it must ask you again.";
  const client = CIMD_CLIENT_SELF_DESCRIBED;
  assert.ok((await renderPicker(makeCaps(), { client: { ...client, cannot_renew: true } })).includes(note));
  assert.equal((await renderPicker(makeCaps(), { client })).includes(note), false);
});
