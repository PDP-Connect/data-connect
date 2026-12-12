// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import postcss from "postcss";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { ConnectorMark } from "../components/connector-mark.tsx";
import { connectorIconIdentityKeys } from "./connector-icon-identity.ts";
import corpus from "./connector-icons/sanitized-assets.json" with { type: "json" };
import { resolveConnectorIcon, resolveSourceIcon, withDistinctMarks } from "./resolve-connector-icon.ts";

// The repository test harness transpiles source JSX with the classic runtime.
Object.assign(globalThis, { React });

test("resolveConnectorIcon resolves every bundled mark by connector key and stable registry ID", () => {
  for (const entry of corpus.entries) {
    const byKey = resolveConnectorIcon(entry.connector_key);
    const byId = resolveConnectorIcon(entry.connector_id);
    assert.equal(byKey?.kind, "inline_svg", entry.connector_key);
    assert.equal(byId?.kind, "inline_svg", entry.connector_id);
    assert.equal(byKey?.svg, entry.svg, entry.connector_key);
    assert.equal(byId?.svg, entry.svg, entry.connector_id);
  }
});

test("known connector key aliases accept underscore and hyphen spellings", () => {
  const hyphen = resolveConnectorIcon("apple-contacts");
  assert.ok(hyphen);
  assert.equal(resolveConnectorIcon("apple_contacts")?.svg, hyphen.svg);
});

test("safe supplied icon wins and unsafe SVG falls back to the genuine bundled mark", () => {
  const custom = { kind: "inline_svg" as const, svg: '<svg viewBox="0 0 1 1"><path d="M0 0" /></svg>' };
  assert.equal(resolveConnectorIcon("amazon", custom)?.svg, custom.svg);
  const unsafe = { kind: "inline_svg" as const, svg: '<svg onload="alert(1)"><path d="M0 0" /></svg>' };
  assert.equal(resolveConnectorIcon("amazon", unsafe)?.svg, resolveConnectorIcon("amazon")?.svg);
});

test("unknown IDs and arbitrary registry origins do not borrow a mark by basename", () => {
  assert.equal(resolveConnectorIcon("not-a-known-connector"), null);
  assert.equal(resolveConnectorIcon("https://attacker.example/connectors/amazon"), null);
  assert.equal(resolveConnectorIcon(""), null);
});

test("ConnectorMark SSR uses stable connector identity when no optional icon was supplied", () => {
  const markup = renderToStaticMarkup(
    createElement(ConnectorMark, { connectorId: "amazon", name: "Custom account label" })
  );
  assert.ok(markup.includes("<svg"));
  assert.ok(markup.includes('viewBox="0 0 24 24"'));
  assert.equal(markup.includes("Custom account label"), false);
});

test("ConnectorMark keeps the first-letter fallback for an unknown connector ID", () => {
  const markup = renderToStaticMarkup(
    createElement(ConnectorMark, { connectorId: "unknown-connector", name: "Example Source" })
  );
  assert.equal(markup.includes("<svg"), false);
  assert.match(markup, /pdpp-monogram[^>]*>E<\/span>/u);
  assert.match(markup, /pdpp-connector-icon--list/u);
});

test("preserves first-party registry aliases without borrowing brands from unrelated URLs", () => {
  assert.deepEqual(
    resolveConnectorIcon("https://registry.pdpp.dev/connectors/apple_contacts/"),
    resolveConnectorIcon("apple-contacts")
  );
  assert.equal(resolveConnectorIcon("https://unrelated.example/connectors/apple-contacts"), null);
});

test("Core source display uses declared provenance without conflating connector identity", () => {
  const sourceId = corpus.entries.find((entry) => entry.connector_key === "amazon")?.source_id;
  assert.ok(sourceId);
  const connector = resolveConnectorIcon("amazon");
  assert.deepEqual(resolveSourceIcon(sourceId), connector);
  assert.equal(resolveConnectorIcon(sourceId), null, "Core source identity is not an operational connector ID");
  assert.equal(resolveSourceIcon("https://unrelated.example/sources/amazon"), null);
  const markup = renderToStaticMarkup(createElement(ConnectorMark, { sourceId, name: "Personal source" }));
  assert.ok(markup.includes("<svg"));
});

test("non-hierarchical URI identities never acquire local-key aliases", () => {
  const underscored = "urn:vendor:foo_bar";
  const hyphenated = "urn:vendor:foo-bar";
  assert.equal(new URL(underscored).protocol, "urn:");
  assert.deepEqual(connectorIconIdentityKeys(underscored), [underscored]);
  assert.deepEqual(connectorIconIdentityKeys(hyphenated), [hyphenated]);
});

const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/u;

// Geometry is a product-wide renderer decision. Parsing every caller catches
// future pages too; a snapshot of today's two reported rows would miss them.
test("product connector marks cannot bypass shared geometry through local rendering or CSS", () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const wrapper = path.join("app", "(console)", "components", "connector-mark.tsx");
  const violations: string[] = [];
  for (const relative of readdirSync(root, { recursive: true })) {
    if (typeof relative !== "string" || relative.includes(".test.")) {
      continue;
    }
    const filename = path.join(root, relative);
    if (relative.endsWith(".css")) {
      postcss.parse(readFileSync(filename, "utf8")).walkRules((rule) => {
        if (rule.selector.includes(".pdpp-connector-icon")) {
          violations.push(`${relative}: icon CSS belongs to the shared renderer`);
        }
      });
      continue;
    }
    if (!SOURCE_FILE.test(relative) || relative === wrapper) {
      continue;
    }
    const source = ts.createSourceFile(
      filename,
      readFileSync(filename, "utf8"),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX
    );
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement)) {
        continue;
      }
      const bindings = statement.importClause?.namedBindings;
      if (
        bindings &&
        ts.isNamedImports(bindings) &&
        bindings.elements.some((binding) => (binding.propertyName ?? binding.name).text === "ConnectorIcon")
      ) {
        violations.push(`${relative}: render ConnectorMark instead of importing ConnectorIcon`);
      }
    }
  }
  assert.deepEqual(violations, []);
});

test("product connector mark API reserves geometry and exposes only text spacing", () => {
  type Overrides = Extract<keyof Parameters<typeof ConnectorMark>[0], "className" | "style" | "size">;
  const acceptsNoGeometryOverrides: Overrides extends never ? true : false = true;
  assert.equal(acceptsNoGeometryOverrides, true);
  const markup = renderToStaticMarkup(
    createElement(ConnectorMark, { connectorId: "claude-code", name: "Account", spacing: "after" })
  );
  // Brief decision 5: a single-colour untiled mark adds its mask fill class and keeps shared spacing.
  assert.match(markup, /class="pdpp-connector-icon(?: [^"]+)* mr-2"/);
});

test("no two bundled connectors answer to the same identity with different marks", () => {
  const owners = new Map<string, string>();
  for (const entry of corpus.entries) {
    for (const identity of [entry.connector_id, entry.connector_key]) {
      for (const key of connectorIconIdentityKeys(identity)) {
        const previous = owners.get(key);
        assert.ok(previous === undefined || previous === entry.connector_key, `${key} is claimed by ${previous} and ${entry.connector_key}`);
        owners.set(key, entry.connector_key);
      }
    }
  }
});

test("withDistinctMarks keeps one connector for each mark and still fills the row from later ones", () => {
  // Corpus entries that draw the same mark: found in the data, so no connector is named here.
  const byMark = new Map<string, string[]>();
  for (const entry of corpus.entries) byMark.set(entry.svg, [...(byMark.get(entry.svg) ?? []), entry.connector_key]);
  const shared = [...byMark.values()].find((keys) => new Set(keys).size >= 2);
  assert.ok(shared, "the bundled corpus has two connectors that share a mark");
  const others = [...byMark.entries()]
    .filter(([, keys]) => !shared.includes(keys[0] ?? ""))
    .slice(0, 3)
    .map(([svg, keys]) => ({ connector_key: keys[0] ?? "", svg }));
  const [firstShared = "", secondShared = ""] = shared;
  const rows = [firstShared, secondShared, ...others.map((entry) => entry.connector_key)].map((connectorKey) => ({ connectorKey, displayName: "" }));
  const kept = withDistinctMarks(rows, 3);
  assert.deepEqual(kept.map((row) => row.connectorKey), [firstShared, ...others.slice(0, 2).map((entry) => entry.connector_key)]);
  const marks = kept.map((row) => resolveConnectorIcon(row.connectorKey)?.svg);
  assert.equal(new Set(marks).size, marks.length, "no mark twice");
});

test("withDistinctMarks judges a connector with no bundled mark by the letter drawn for it, not by its key", () => {
  // Neither connector has a bundled mark, so each is drawn as the first letter of its name: "Gamma" and "Garden" draw one mark.
  const rows = [
    { connectorKey: "unknown-a", displayName: "Gamma" },
    { connectorKey: "unknown-b", displayName: "Garden" },
    { connectorKey: "unknown-c", displayName: "Delta" },
  ];
  const kept = withDistinctMarks(rows, 5);
  assert.deepEqual(kept.map((row) => row.displayName), ["Gamma", "Delta"]);
  const drawn = kept.map((row) => renderToStaticMarkup(createElement(ConnectorMark, { connectorId: row.connectorKey, name: row.displayName })));
  assert.equal(new Set(drawn).size, drawn.length, "no mark drawn twice");
});

test("withDistinctMarks does not count the same letter in a different case as another mark", () => {
  const rows = [
    { connectorKey: "unknown-a", displayName: "alpha" },
    { connectorKey: "unknown-b", displayName: "Alpine" },
  ];
  assert.equal(withDistinctMarks(rows, 5).length, 1);
  const drawn = rows.map((row) => renderToStaticMarkup(createElement(ConnectorMark, { connectorId: row.connectorKey, name: row.displayName })));
  assert.equal(drawn[0], drawn[1], "the two really are drawn alike, which is why only one is kept");
});

test("withDistinctMarks keeps connectors with different drawn marks and fills the row up to its limit", () => {
  const rows = ["Alpha", "Beta", "Gamma", "Delta"].map((displayName, index) => ({ connectorKey: `unknown-${index}`, displayName }));
  assert.deepEqual(withDistinctMarks(rows, 3).map((row) => row.displayName), ["Alpha", "Beta", "Gamma"]);
});
