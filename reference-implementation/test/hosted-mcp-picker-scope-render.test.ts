// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Render-layer lock-in for the picker's per-stream scope controls.
 *
 * The picker used to grant every field of every checked stream with no date
 * bound. These tests pin the two properties that make the new controls safe
 * rather than merely present:
 *
 *   1. a control is rendered only where the declaration supports it —
 *      `selection.fields` for fields, `consent_time_field` for dates. Offering
 *      either where the manifest lacks it produces a 400 at issuance, after
 *      the owner has already chosen;
 *   2. schema-required fields render checked AND disabled (spec-core.md:764
 *      makes them the consent floor), so the owner sees what they cannot
 *      exclude rather than unchecking it and being overruled silently.
 *
 * The disclosure stays closed by default, so the common path — check a stream,
 * get all of it — is unchanged.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { isApprovalOfferedKind } from "@pdpp/display";
import { readShippedManifests } from "./helpers/shipped-manifests.ts";
import { HOSTED_UI_CSS } from "../server/hosted-ui.ts";

import { canonicalConnectorKey } from "../server/connector-key.ts";
import {
  encodeHostedMcpSelection,
  encodeHostedMcpStreamSelection,
  hostedMcpSourceKey,
} from "../server/hosted-mcp-selection.ts";
import { scopeFieldsInputName, scopeSinceInputName } from "../server/hosted-mcp-stream-scope.ts";
import { escapeHtml, renderKeyValueList } from "../server/hosted-ui.ts";
import {
  type ConsentPickerCapabilities,
  type ConsentUiRenderer,
  buildHostedMcpConsentChallengeModel,
  listHostedMcpPickerRows,
  renderHostedMcpSourceSelection,
} from "../server/routes/as-consent-ui-helpers.ts";

const ui: ConsentUiRenderer = {
  escapeHtml,
  renderActionRow: (actions) => actions.map((a) => `<button>${escapeHtml(a.label)}</button>`).join("\n"),
  renderHostedDocument: ({ body }) => `<!doctype html><html><body>${body}</body></html>`,
  renderKeyValueList,
  renderPageIntro: ({ title }) => `<h1>${escapeHtml(title)}</h1>`,
  renderResultState: ({ title, body }) => `<div>${escapeHtml(title)}${escapeHtml(body)}</div>`,
  renderSurface: ({ children }) => `<section>${children}</section>`,
};

const CONNECTOR_ID = "https://registry.pdpp.dev/connectors/chatgpt";

// Three streams covering the capability matrix: both axes, fields only, and
// neither. Shaped like the real ChatGPT manifest.
const MANIFEST = {
  display_name: "ChatGPT",
  source_declaration: { source: { id: CONNECTOR_ID, kind: "connector" } },
  streams: [
    {
      consent_time_field: "create_time",
      description: "Your conversations",
      name: "messages",
      schema: {
        properties: { author: {}, content: {}, conversation_id: {}, create_time: { type: "string", format: "date-time" }, id: {} },
        required: ["id", "conversation_id"],
      },
      selection: { fields: true },
    },
    {
      description: "Saved memories",
      name: "memories",
      schema: { properties: { content: {}, id: {} }, required: ["id"] },
      selection: { fields: true },
    },
    {
      description: "Settings",
      name: "settings",
      schema: { properties: { theme: {} }, required: [] },
      selection: { fields: false },
    },
  ],
};

const AUTHORIZE_QUERY = {
  client_id: "client_demo",
  code_challenge: "a".repeat(43),
  code_challenge_method: "S256",
  redirect_uri: "https://client.example/callback",
  response_type: "code",
  scope: "mcp",
  state: "scope-render-test",
};

const SOURCE_KEY = hostedMcpSourceKey({ connectionId: "cin_1", connectorId: CONNECTOR_ID });

function makeCaps(): ConsentPickerCapabilities {
  return {
    canonicalConnectorKey,
    encodeHostedMcpSelection,
    encodeHostedMcpStreamSelection,
    getConnectorManifest: async (connectorId: string) => (connectorId === CONNECTOR_ID ? MANIFEST : null),
    hostedMcpSourceKey,
    isInternalConnectorId: () => false,
    listActiveBindingsForGrant: async () => [{ connectorInstanceId: "cin_1" }],
    listRegisteredConnectorIds: async () => [CONNECTOR_ID],
    listKnownEmptyStreams: async () => [],
    projectBindingForWire: () => ({ connection_id: "cin_1", display_name: "Personal" }),
  } as unknown as ConsentPickerCapabilities;
}

function renderPicker(): Promise<string> {
  return renderHostedMcpSourceSelection("owner_local", AUTHORIZE_QUERY, "csrf-token", "PDPP", makeCaps(), ui, {});
}

test("picker marks source-authored copy once per source", async () => {
  const plain = await renderPicker();
  const manifest = {
    ...MANIFEST,
    streams: MANIFEST.streams.map((stream) => stream.name === "messages" ? {
      ...stream,
      display: { label: "Messages & notes", detail: "Message <details>", fields: { create_time: { meaning: "When the message was written" } } },
    } : stream.name === "memories" ? { ...stream, display: { detail: "Notes you kept" } } : stream),
  };
  const caps = { ...makeCaps(), getConnectorManifest: async () => manifest };
  const marked = await renderHostedMcpSourceSelection("owner_local", AUTHORIZE_QUERY, "csrf-token", "PDPP", caps, ui, {});
  assert.doesNotMatch(plain, /data-approval-source-authorship/);
  assert.equal((marked.match(/data-approval-source-authorship/g) ?? []).length, 1);
  assert.match(marked, /data-approval-source-authorship><bdi>Your server describes<\/bdi>/);
  assert.match(marked, /data-authorship="manifest" data-approval-stream-description[^>]*>Message &lt;details&gt;<\/bdi>/);
  assert.match(marked, /data-authorship="manifest" data-approval-stream-description[^>]*>Notes you kept<\/bdi>/);
  assert.match(marked, /Dates use: <bdi data-authorship="manifest">When the message was written<\/bdi>/);
});

test("consent preserves shipped stream display labels, scope details, and field descriptions", async () => {
  let displayedStreams = 0;
  let describedFields = 0;
  for (const entry of readShippedManifests()) {
    const manifest = entry.manifest as {
      streams: Array<{
        name: string;
        display?: { label?: string; detail?: string };
        schema?: { properties?: Record<string, { description?: string }> };
      }>;
    };
    const caps = { ...makeCaps(), getConnectorManifest: async () => manifest };
    const rows = await listHostedMcpPickerRows(caps, "owner_local");
    const model = await buildHostedMcpConsentChallengeModel("challenge", "owner_local", caps, ui, null);
    for (const declaration of manifest.streams) {
      const stream = model.sources[0]?.streams.find((candidate) => candidate.name === declaration.name);
      // A bookkeeping list no approval page offers is left out of both pages' choices.
      if (!isApprovalOfferedKind(declaration.name)) {
        assert.equal(stream, undefined, `${entry.file}: ${declaration.name} is not offered`);
        continue;
      }
      assert.ok(stream, `${entry.file}: ${declaration.name}`);
      if (declaration.display?.label) {
        displayedStreams += 1;
        assert.deepEqual(rows[0]?.streams.find((candidate) => candidate.name === declaration.name)?.display, declaration.display);
        assert.equal(stream.label, declaration.display.label.trim());
      }
      // The one line about a type is display.detail; no detail, no line —
      // never the stream description.
      assert.equal(stream.sentence, declaration.display?.detail?.trim() ?? "");
      for (const field of stream.fields) {
        const description = declaration.schema?.properties?.[field.name]?.description;
        if (description) {
          describedFields += 1;
          assert.equal(field.description, description.trim());
        }
      }
      if (entry.file === "spotify.json" && declaration.name === "playlists") {
        assert.equal(stream.label, "Your playlists");
        assert.match(stream.sentence, /ownership.*collaborative.*track counts.*snapshot IDs/);
      }
    }
  }
  assert.ok(displayedStreams >= 160, "all shipped display declarations are exercised");
  assert.ok(describedFields >= 47, "all shipped selectable field descriptions are exercised");
});

test("a stream with only a description shows no line on either approval page", async () => {
  const caps = makeCaps();
  const model = await buildHostedMcpConsentChallengeModel("challenge", "owner_local", caps, ui, null);
  for (const stream of model.sources[0]?.streams ?? []) {
    assert.equal(stream.sentence, "", `${stream.name}: description must not become the line`);
  }
  const html = await renderPicker();
  assert.doesNotMatch(html, /hosted-ui-stream-meta"><bdi>(Your conversations|Saved memories|Settings)</, "server chooser shows no description line");
  assert.ok(!html.includes("Your conversations") && !html.includes("Saved memories"));
});

test("consent falls back honestly when display metadata is absent or blank", async () => {
  const caps = makeCaps();
  caps.getConnectorManifest = async () => ({
    ...MANIFEST,
    streams: MANIFEST.streams.map((stream) => ({ ...stream, display: { label: "  ", detail: " " } })),
  });
  const model = await buildHostedMcpConsentChallengeModel("challenge", "owner_local", caps, ui, null);
  const stream = model.sources[0]?.streams[0];
  assert.equal(stream?.label, "Messages", "label humanizes the name, never reads the description");
  assert.equal(stream?.sentence, "", "blank detail shows no line, with no description fallback");
  assert.deepEqual(stream?.fields.find((field) => field.name === "author"), { name: "author", required: false });
});

test("consent uses JSON Schema field titles without changing field identifiers", async () => {
  const caps = makeCaps();
  caps.getConnectorManifest = async () => ({
    ...MANIFEST,
    streams: [{
      name: "messages",
      selection: { fields: true },
      schema: {
        properties: {
          author_id: { title: " Author ", description: "Who wrote this message." },
          empty_title: { title: " " },
          invalid_title: { title: 42 },
        },
      },
    }],
  });
  const model = await buildHostedMcpConsentChallengeModel("challenge", "owner_local", caps, ui, null);
  assert.deepEqual(model.sources[0]?.streams[0]?.fields, [
    { description: "Who wrote this message.", label: "Author", name: "author_id", required: false },
    { name: "empty_title", required: false },
    { name: "invalid_title", required: false },
  ]);
});

test("a stream declaring both capabilities gets both controls", async () => {
  const html = await renderPicker();

  assert.match(html, /data-hosted-mcp-stream-scope[^>]*data-stream="messages"/, "messages gets a scope disclosure");
  assert.ok(html.includes(scopeFieldsInputName(SOURCE_KEY, "messages")), "field checkboxes are named per stream");
  assert.ok(html.includes(scopeSinceInputName(SOURCE_KEY, "messages")), "a start-date input is offered");
});

test("schema-required fields are checked and disabled, not hidden", async () => {
  const html = await renderPicker();

  // spec-core.md:764 — required fields are the consent floor. The owner must
  // be able to see what they cannot exclude.
  assert.match(
    html,
    /hosted-ui-scope-field--required[^>]*><input type="checkbox" checked disabled \/>/,
    "required fields render checked and disabled"
  );
  assert.match(html, /always included/, "and are labelled as such");
});

test("only optional fields are submittable, so the floor cannot be unchecked", async () => {
  const html = await renderPicker();
  const fieldsName = scopeFieldsInputName(SOURCE_KEY, "messages");
  const submittable = [...html.matchAll(new RegExp(`name="${fieldsName}" value="([^"]+)"`, "g"))].map((m) => m[1]);

  assert.deepEqual(submittable.sort(), ["author", "content", "create_time"], "required fields carry no form value");
});

test("a stream with no consent_time_field is offered no date control", async () => {
  const html = await renderPicker();

  // spec-core.md:547 — absence is the normative signal that the stream has no
  // temporal scope. Offering the control anyway would 400 at issuance.
  assert.equal(html.includes(scopeSinceInputName(SOURCE_KEY, "memories")), false, "no date input for memories");
  assert.ok(html.includes(scopeFieldsInputName(SOURCE_KEY, "memories")), "but its fields are still narrowable");
});

test("a stream that supports neither axis renders no scope control at all", async () => {
  const html = await renderPicker();

  // `settings` declares selection.fields: false and no consent_time_field.
  assert.equal(
    /data-hosted-mcp-stream-scope[^>]*data-stream="settings"/.test(html),
    false,
    "silence is the correct rendering of an inapplicable control"
  );
});

test("a closed disclosure says everything is included, without counting fields", async () => {
  const html = await renderPicker();
  const summaries = [...html.matchAll(/<summary class="hosted-ui-scope-summary"><svg class="hosted-ui-disclosure-chevron" data-approval-chevron[^>]*>.*?<\/svg><bdi>([^<]*)<\/bdi><\/summary>/g)].map((m) => m[1]);

  // messages narrows fields and dates; memories narrows fields only.
  assert.ok(summaries.includes("Everything · all dates"), summaries.join(" | "));
  assert.equal(summaries.some((summary) => /\bfields\b/.test(summary ?? "")), false, "no field count while nothing is left out");
});

test("the disclosure is closed by default, so the common path is unchanged", async () => {
  const html = await renderPicker();
  const disclosure = html.match(/<details class="hosted-ui-scope"[^>]*>/g) ?? [];

  assert.ok(disclosure.length > 0, "the disclosures exist");
  assert.equal(
    disclosure.some((tag) => tag.includes(" open")),
    false,
    "checking a stream still means 'all of it' without any extra clicks"
  );
});

test("the scope disclosure uses the page chevron, not the browser triangle, and Technical details is quiet", async () => {
  const html = await renderPicker();
  assert.match(html, /\.hosted-ui-scope-summary \{[^}]*list-style: none;/);
  assert.match(html, /\.hosted-ui-scope-summary::-webkit-details-marker \{[^}]*display: none;/);
  // Technical details is styled once, in the stylesheet every server approval page shares.
  assert.match(HOSTED_UI_CSS, /\[data-approval-foot="technical"\] > summary,\n\.hosted-ui-console-page \[data-approval-foot="technical"\] > summary \{[^}]*color: var\(--muted-foreground\);[^}]*text-decoration: underline;/);
  assert.doesNotMatch(html + HOSTED_UI_CSS, /\[data-approval-foot="technical"\] > summary \{[^}]*color: var\(--primary\);/);
});

test("the owner never reads protocol vocabulary on the scope controls", async () => {
  const html = await renderPicker();

  for (const jargon of ["time_range", "consent_time_field", "selection.fields", "schema.required"]) {
    assert.equal(html.includes(jargon), false, `${jargon} must not reach the owner surface`);
  }
  // The time field is rendered as a verb, per spec-core.md:545.
  assert.match(html, /<bdi>created<\/bdi> on or after/, "temporal scope reads in the stream's own terms with bidi isolation");
});
