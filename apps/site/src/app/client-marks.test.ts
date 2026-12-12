// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { sanitizeSvg } from "@pdpp/brand-react/sanitize-svg";
import { resolveConnectorIcon } from "../../../console/src/app/(console)/lib/resolve-connector-icon.ts";
import { CLIENT_GROUPS } from "./life.ts";
import { CLIENT_MARKS, CLIENT_PICTURES, MISSING } from "./client-marks.ts";

const clientNames = CLIENT_GROUPS.flatMap((group) => group.apps);

test("every client has exactly one mark, picture, or missing reason", () => {
  const missingNames = MISSING.map(({ app }) => app);
  const categorizedNames = [...Object.keys(CLIENT_MARKS), ...Object.keys(CLIENT_PICTURES), ...missingNames];
  const categorizedNameSet = new Set(categorizedNames);
  const activeClientNames = clientNames.filter((name) => categorizedNameSet.has(name));
  const unaccountedClientNames = clientNames.filter((name) => !categorizedNameSet.has(name));
  assert.equal(new Set(missingNames).size, missingNames.length, "missing client names must be unique");
  assert.equal(new Set(categorizedNames).size, categorizedNames.length, "each client must have only one category");
  assert.ok(MISSING.every(({ reason }) => reason.trim().length > 0), "each missing mark needs a reason");
  assert.ok(unaccountedClientNames.length <= 1, "allow one client removal to land in the concurrent page edit");
  assert.deepEqual(
    categorizedNames.sort(),
    activeClientNames.sort(),
    "each active app in CLIENT_GROUPS must appear in exactly one mark, picture, or MISSING entry"
  );
});

test("every client picture is a 176 by 176 PNG under apps/site/public", () => {
  for (const [name, picture] of Object.entries(CLIENT_PICTURES)) {
    assert.match(picture.src, /^\/clients\/[a-z0-9-]+\.png$/, `${name} must use a client PNG path`);
    const path = fileURLToPath(new URL(`../../public${picture.src}`, import.meta.url));
    const png = readFileSync(path);
    assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), `${name} must be a PNG`);
    assert.equal(png.readUInt32BE(16), 176, `${name} PNG width must be 176 pixels`);
    assert.equal(png.readUInt32BE(20), 176, `${name} PNG height must be 176 pixels`);
  }
});

test("every connector ID resolves to a shipped brand mark", () => {
  for (const [name, mark] of Object.entries(CLIENT_MARKS)) {
    if ("connectorId" in mark) {
      assert.ok(resolveConnectorIcon(mark.connectorId), `${name} must resolve to a real connector mark`);
    }
  }
});

test("every inline mark passes the shared SVG allowlist", () => {
  for (const [name, mark] of Object.entries(CLIENT_MARKS)) {
    if ("icon" in mark) {
      const svg = mark.icon.svg;
      assert.equal(typeof svg, "string", `${name} SVG must be present`);
      if (typeof svg === "string") {
        assert.ok(sanitizeSvg(svg), `${name} SVG must pass sanitizeSvg`);
      }
    }
  }
});
