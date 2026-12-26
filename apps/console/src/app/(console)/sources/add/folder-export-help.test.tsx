// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FolderExportHelp } from "./folder-export-help.tsx";

Object.assign(globalThis, { React });

test("a folder source says what to export, each step on its own line, and links only to secure pages", () => {
  const html = renderToStaticMarkup(
    <FolderExportHelp
      help={{
        acquisitionMethods: [
          { detail: "Open Photos. Choose File > Export.", helpUrl: "https://example.com/export", label: "Export from Photos", platform: "device", posture: "primary" },
          { detail: null, helpUrl: "https://example.com/export", label: "Same page", platform: null, posture: "secondary" },
          { detail: "Another way.", helpUrl: "javascript:alert(1)", label: "Unsafe", platform: null, posture: "secondary" },
        ],
        description: "Put the exported files in the import folder.",
        helpText: null,
        helpUrl: "http://example.com/plain",
        label: "Photos library export",
      }}
    />
  );
  for (const words of ["Photos library export", "Put the exported files in the import folder.", ">Open Photos.<", ">Choose File &gt; Export.<"]) {
    assert.ok(html.includes(words), words);
  }
  assert.deepEqual([...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1]), ["https://example.com/export"]);
});

test("without words nothing is drawn", () => {
  assert.equal(renderToStaticMarkup(<FolderExportHelp help={null} />), "");
});
