// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { ConnectorMark } from "../components/connector-mark.tsx";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { resolveManifestDisplayMark } from "./resolve-manifest-display-mark.ts";

Object.assign(globalThis, { React });

const MONOGRAM_CLASS = /class="pdpp-monogram\b/;
const SVG_TAG = /<svg\b/;
const WHITE_GLYPH = '<svg viewBox="0 0 24 24" fill="#FFFFFF"><path d="M1 2h20v20z"/></svg>';
const INLINE_GLYPH = '<svg viewBox="0 0 24 24"><path d="M3 3h18v18z"/></svg>';

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "display-mark-"));
  try {
    await mkdir(join(dir, "icons"));
    await writeFile(join(dir, "icons", "white.svg"), WHITE_GLYPH);
    await run(dir);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}

test("a path-resolved glyph takes the declared brand backdrop", async () => {
  await withDir(async (dir) => {
    const mark = await resolveManifestDisplayMark(
      { brand: { background_color: "#FF9900", icon: "icons/white.svg" }, connector_id: "zz-new", connector_key: "zz-new" },
      dir
    );
    assert.deepEqual(mark, {
      icon: { backgroundColor: "#FF9900", kind: "inline_svg", svg: WHITE_GLYPH },
      source: "manifest",
    });
  });
});

test("an inline mark wins over brand.icon, and its own backdrop wins over the declared one", async () => {
  await withDir(async (dir) => {
    const mark = await resolveManifestDisplayMark(
      {
        brand: { background_color: "#FF9900", icon: "icons/white.svg" },
        connector_id: "zz-new",
        icon: { backgroundColor: "#112233", kind: "inline_svg", svg: INLINE_GLYPH },
      },
      dir
    );
    assert.deepEqual(mark.icon, { backgroundColor: "#112233", kind: "inline_svg", svg: INLINE_GLYPH });
    const declaredOnly = await resolveManifestDisplayMark(
      { brand: { background_color: "#FF9900" }, connector_id: "zz-new", icon: { kind: "inline_svg", svg: INLINE_GLYPH } },
      dir
    );
    assert.equal(declaredOnly.icon?.backgroundColor, "#FF9900");
  });
});

test("a declared backdrop that is not a six-digit hex colour is dropped", async () => {
  await withDir(async (dir) => {
    const mark = await resolveManifestDisplayMark(
      { brand: { background_color: "url(javascript:0)", icon: "icons/white.svg" }, connector_id: "zz-new" },
      dir
    );
    assert.equal(mark.icon?.backgroundColor, undefined);
    assert.equal(mark.icon?.svg, WHITE_GLYPH);
  });
});

test("a manifest without artwork sends a coloured letter instead of a bundled icon", async () => {
  await withDir(async (dir) => {
    const mark = await resolveManifestDisplayMark(
      { brand: { background_color: "#000001" }, connector_id: "https://registry.pdpp.dev/connectors/amazon", connector_key: "amazon" },
      dir
    );
    assert.equal(mark.source, undefined);
    assert.equal(mark.icon?.backgroundColor, "#000001");
    for (const tileSize of ["list", "subject"] as const) {
      const html = renderToStaticMarkup(React.createElement(ConnectorMark, { connectorId: "amazon", name: "Amazon", icon: mark.icon, tileSize }));
      assert.match(html, /background-color:#000001/);
      assert.match(html, new RegExp(`pdpp-connector-icon--${tileSize}`));
      assert.match(html, />A<\/span>/);
      assert.doesNotMatch(html, SVG_TAG);
    }
  });
});

for (const key of ["instagram", "zz-unknown", "figma", "f-igma", "GITHUB"]) {
  test(`a connector without a declared or bundled icon renders a monogram: ${key}`, async () => {
    const mark = await resolveManifestDisplayMark({ connector_id: key, connector_key: key }, null);
    assert.deepEqual(mark, { icon: { kind: "letter-tile" }, source: undefined });
    // Unknown services have no brand colour; use the shared inverse text
    // surface tokens so the letter follows both themes rather than hard-coding grey.
    for (const theme of ["light", "dark"] as const) {
      for (const tileSize of ["list", "subject"] as const) {
        const rendered = renderToStaticMarkup(React.createElement("div", { "data-theme": theme },
          React.createElement(ConnectorMark, { connectorId: key, icon: mark.icon, name: "Example source", tileSize })));
        assert.match(rendered, /background-color:var\(--foreground\);color:var\(--background\)/);
        assert.match(rendered, />E<\/span>/);
        assert.match(rendered, new RegExp(`pdpp-connector-icon--${tileSize}`));
        assert.match(rendered, MONOGRAM_CLASS);
        assert.doesNotMatch(rendered, SVG_TAG);
      }
    }
  });
}

test("an unreadable brand.icon falls through to the bundled mark", async () => {
  await withDir(async (dir) => {
    const mark = await resolveManifestDisplayMark(
      { brand: { icon: "icons/missing.svg" }, connector_id: "amazon", connector_key: "amazon" },
      dir
    );
    assert.equal(mark.source, "bundled");
  });
});
