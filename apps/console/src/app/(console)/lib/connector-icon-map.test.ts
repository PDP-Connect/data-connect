// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { buildConnectorIconMap, catalogEntryIcon } from "./connector-icon-map.ts";
import iconCorpus from "./connector-icons/sanitized-assets.json" with { type: "json" };
import { resolveConnectorIcon } from "./resolve-connector-icon.ts";
import { resolveManifestDisplayMark } from "./resolve-manifest-display-mark.ts";

const UNSAFE_ONLOAD = /onload/iu;
const GITHUB_SVG = iconCorpus.entries.find((entry) => entry.connector_key === "github")?.svg;
assert.ok(GITHUB_SVG);

const INLINE_MANIFEST_MARK = {
  color: "#123456",
  kind: "inline_svg",
  svg: GITHUB_SVG,
} as const;
const INLINE_TEMPLATE_MARK = {
  color: "#654321",
  kind: "inline_svg",
  svg: GITHUB_SVG,
} as const;

test("projects pinned upstream marks by exact connector key and canonical ID", async () => {
  const icons = await buildConnectorIconMap(
    [],
    [{ connector_id: "https://registry.pdpp.dev/connectors/github", connector_key: "github" }]
  );

  assert.ok(icons.github?.svg?.startsWith("<svg"));
  assert.equal(icons["https://registry.pdpp.dev/connectors/github"], icons.github);
});

test("keeps a bundled mark when only one explicit template identity is covered", async () => {
  const bundled = iconCorpus.entries[0];
  assert.ok(bundled);
  const byKeyId = "https://catalog.example/connectors/template-only";
  const byIdKey = "template-only";
  const projected = await buildConnectorIconMap(
    [],
    [
      { connector_id: byKeyId, connector_key: bundled.connector_key },
      { connector_id: bundled.connector_id, connector_key: byIdKey },
    ]
  );

  assert.equal(projected[byKeyId]?.svg, bundled.svg);
  assert.equal(projected[byIdKey]?.svg, bundled.svg);
  assert.equal(projected[bundled.connector_key]?.svg, bundled.svg);
});

test("does not replace distinct bundled marks when the two template identities are both covered", async () => {
  const [byId, byKey] = iconCorpus.entries;
  assert.ok(byId && byKey && byId.svg !== byKey.svg);
  const projected = await buildConnectorIconMap(
    [],
    [{ connector_id: byId.connector_id, connector_key: byKey.connector_key }]
  );
  assert.equal(projected[byId.connector_id]?.svg, byId.svg);
  assert.equal(projected[byKey.connector_key]?.svg, byKey.svg);
});

test("conflicting explicit template aliases use the generic mark without removing their bundled marks", async () => {
  const [first, second] = iconCorpus.entries;
  assert.ok(first && second && first.svg !== second.svg);
  const alias = "https://catalog.example/connectors/ambiguous";
  const warn = mock.method(console, "warn", () => undefined);
  try {
    const projected = await buildConnectorIconMap(
      [],
      [
        { connector_id: alias, connector_key: first.connector_key },
        { connector_id: alias, connector_key: second.connector_key },
      ]
    );
    assert.equal(projected[alias], undefined);
    assert.equal(projected[first.connector_key]?.svg, first.svg);
    assert.equal(projected[second.connector_key]?.svg, second.svg);
  } finally {
    warn.mock.restore();
  }
});

test("maps the existing underscore spelling to its hyphenated connector identity", async () => {
  const icons = await buildConnectorIconMap([], []);
  assert.deepEqual(icons.apple_photos, icons["apple-photos"]);
});

test("preserves the valid inline owner-template mark over the pinned asset", async () => {
  const icons = await buildConnectorIconMap(
    [],
    [{ connector_id: "github", connector_key: "github", icon: INLINE_TEMPLATE_MARK }]
  );

  assert.deepEqual(icons.github, INLINE_TEMPLATE_MARK);
});

test("a template mark beats a manifest's fallback mark but not the manifest's own", async () => {
  const bundled = await resolveManifestDisplayMark({ connector_id: "github", connector_key: "github" }, "/nonexistent");
  assert.equal(bundled.source, undefined);
  assert.equal(bundled.icon?.kind, "letter-tile");
  const withFallback = await buildConnectorIconMap(
    [{ connector_id: "github", connector_key: "github", icon: bundled.icon, resolvedIconSource: bundled.source }],
    [{ connector_id: "github", connector_key: "github", icon: INLINE_TEMPLATE_MARK }]
  );
  assert.deepEqual(withFallback.github, INLINE_TEMPLATE_MARK);

  const own = await buildConnectorIconMap(
    [{ connector_id: "github", connector_key: "github", icon: INLINE_MANIFEST_MARK, resolvedIconSource: "manifest" }],
    [{ connector_id: "github", connector_key: "github", icon: INLINE_TEMPLATE_MARK }]
  );
  assert.deepEqual(own.github, INLINE_MANIFEST_MARK);
});

test("a manifest and a template that disagree yield the same mark on every surface", async () => {
  const manifest = { connector_id: "github", connector_key: "github", icon: INLINE_MANIFEST_MARK } as const;
  // Setup pages render the resolved manifest mark; summary and add pages read the map.
  const setup = (await resolveManifestDisplayMark(manifest, "/nonexistent")).icon;
  const withTemplate = await buildConnectorIconMap(
    [manifest],
    [{ connector_id: "github", connector_key: "github", icon: INLINE_TEMPLATE_MARK }]
  );
  const withoutTemplate = await buildConnectorIconMap([manifest], []);

  assert.deepEqual(setup, withTemplate.github);
  assert.deepEqual(setup, withoutTemplate.github);
  assert.equal(withTemplate.github?.color, INLINE_MANIFEST_MARK.color);
});

test("preserves an explicitly supplied safe inline manifest mark over the pinned asset", async () => {
  const icons = await buildConnectorIconMap(
    [{ connector_id: "github", connector_key: "github", icon: INLINE_MANIFEST_MARK }],
    []
  );

  assert.deepEqual(icons.github, INLINE_MANIFEST_MARK);
});

test("rejects unsafe inline SVG and keeps the pinned safe asset", async () => {
  const icons = await buildConnectorIconMap(
    [
      {
        connector_id: "github",
        connector_key: "github",
        icon: { kind: "inline_svg", svg: '<svg onload="alert(1)"><path d="M1 2" /></svg>' },
      },
    ],
    []
  );

  assert.ok(icons.github?.svg?.startsWith("<svg"));
  assert.doesNotMatch(icons.github?.svg ?? "", UNSAFE_ONLOAD);
});

test("keeps every pinned connector glyph and its declared background without optional manifests", async () => {
  const icons = await buildConnectorIconMap([], []);
  for (const entry of iconCorpus.entries) {
    const icon = icons[entry.connector_key];
    assert.equal(icon?.svg, entry.svg, entry.connector_key);
    assert.equal(icon?.backgroundColor, entry.background_color, entry.connector_key);
    assert.equal(icons[entry.connector_id], icon, entry.connector_key);
  }
});

test("an iconless owner template preserves a custom manifest mark", async () => {
  const icons = await buildConnectorIconMap(
    [{ connector_id: "github", connector_key: "github", icon: INLINE_MANIFEST_MARK }],
    [{ connector_id: "github", connector_key: "github" }]
  );
  assert.deepEqual(icons.github, INLINE_MANIFEST_MARK);
});

test("a catalog entry keeps its own mark when the map does not index its key", async () => {
  const icons = await buildConnectorIconMap([], []);
  assert.deepEqual(
    catalogEntryIcon({ connectorKey: "not-in-the-map", icon: INLINE_TEMPLATE_MARK }, icons),
    INLINE_TEMPLATE_MARK
  );
  assert.equal(catalogEntryIcon({ connectorKey: "not-in-the-map" }, icons), null);
  assert.deepEqual(catalogEntryIcon({ connectorKey: "github", icon: INLINE_TEMPLATE_MARK }, icons), icons.github);
});

test("a catalog entry's own unsafe mark is rejected when the map misses its key", async () => {
  const icons = await buildConnectorIconMap([], []);
  const unsafe = {
    kind: "inline_svg",
    svg: '<svg viewBox="0 0 24 24" onload="alert(1)"><script>alert(1)</script><path d="M0 0"/></svg>',
  };
  assert.equal(catalogEntryIcon({ connectorKey: "not-in-the-map", icon: unsafe }, icons), null);
  assert.equal(
    catalogEntryIcon(
      { connectorKey: "not-in-the-map", icon: { ...INLINE_TEMPLATE_MARK, backgroundColor: "red;x:y" } },
      icons
    )?.backgroundColor,
    undefined
  );
});

test("two manifests whose identities collide on _/- spelling get no mark from that layer", async () => {
  const warn = mock.method(console, "warn", () => undefined);
  try {
    const mark = (svg: string) => ({ kind: "inline_svg", svg }) as const;
    const icons = await buildConnectorIconMap(
      [
        {
          connector_id: "foo-bar",
          connector_key: "foo-bar",
          icon: mark('<svg viewBox="0 0 24 24"><path d="M0 0z"/></svg>'),
        },
        {
          connector_id: "foo_bar",
          connector_key: "foo_bar",
          icon: mark('<svg viewBox="0 0 24 24"><path d="M1 1z"/></svg>'),
        },
      ] as never,
      []
    );
    assert.equal(icons["foo-bar"], undefined, "the later manifest must not silently take the earlier one's identity");
    assert.equal(icons.foo_bar, undefined);
    assert.ok(warn.mock.calls.length > 0, "the collision is reported");
  } finally {
    warn.mock.restore();
  }
});

test("two manifests that resolve to the same mark under one identity are not a collision", async () => {
  const warn = mock.method(console, "warn", () => undefined);
  try {
    const icons = await buildConnectorIconMap(
      [
        { connector_id: "foo-bar", connector_key: "foo-bar", icon: INLINE_MANIFEST_MARK },
        { connector_id: "foo_bar", connector_key: "foo_bar", icon: INLINE_MANIFEST_MARK },
      ] as never,
      []
    );
    assert.deepEqual(icons["foo-bar"], INLINE_MANIFEST_MARK);
    assert.equal(warn.mock.calls.length, 0);
  } finally {
    warn.mock.restore();
  }
});

test("the map's bundled layer is the resolver's bundled corpus, identity for identity", async () => {
  const icons = await buildConnectorIconMap([], []);
  for (const entry of iconCorpus.entries) {
    assert.deepEqual(icons[entry.connector_key], resolveConnectorIcon(entry.connector_id), entry.connector_key);
  }
});
