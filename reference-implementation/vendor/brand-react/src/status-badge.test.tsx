// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { StatusBadge } from "./status-badge.tsx";

test("the default badge keeps the words and supplies no decorative dot", () => {
  assert.equal(
    renderToStaticMarkup(<StatusBadge>Ready & waiting</StatusBadge>),
    '<span class="rr-g-state" data-tone="none"><span>Ready &amp; waiting</span></span>'
  );
});

test("each colored tone keeps the decoration hidden from assistive technology", () => {
  for (const tone of ["attention", "accent", "danger"] as const) {
    assert.equal(
      renderToStaticMarkup(
        <StatusBadge className="extra" tone={tone}>
          <strong>Status</strong>
        </StatusBadge>
      ),
      `<span class="rr-g-state extra" data-tone="${tone}"><span aria-hidden="true" class="rr-g-state__dot"></span><span><strong>Status</strong></span></span>`
    );
  }
});
