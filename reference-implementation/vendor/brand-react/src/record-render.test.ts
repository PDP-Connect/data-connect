// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RecordField } from "./record-render.tsx";
(globalThis as typeof globalThis & { React?: typeof React }).React = React;

test("impossible calendar dates remain as supplied rather than rolling into another month", () => {
  for (const value of ["2026-02-30", "2026-02-30T12:00:00Z", "2025-02-29"]) {
    assert.ok(renderToStaticMarkup(React.createElement(RecordField, { fieldKey: "date", value })).includes(value));
  }
  assert.ok(
    !renderToStaticMarkup(React.createElement(RecordField, { fieldKey: "date", value: "2024-02-29" })).includes(
      ">2024-02-29<",
    ),
  );
});
