// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { StateTone } from "./state-mark.tsx";
import { StateMark } from "./state-mark.tsx";

// The StateMark this wrapper replaced, copied verbatim, so the test fails if the shared badge's markup drifts.
function OldStateMark({
  tone = "none",
  children,
  className,
}: {
  tone?: StateTone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span className={className ? `rr-g-state ${className}` : "rr-g-state"} data-tone={tone}>
      {tone === "none" ? null : <span aria-hidden="true" className="rr-g-state__dot" />}
      <span>{children}</span>
    </span>
  );
}

test("StateMark renders the same markup as before for every tone, with and without a class", () => {
  for (const tone of ["attention", "accent", "danger", "none"] as const) {
    for (const className of [undefined, "extra"]) {
      assert.equal(
        renderToStaticMarkup(
          <StateMark className={className} tone={tone}>
            Waiting for you
          </StateMark>
        ),
        renderToStaticMarkup(
          <OldStateMark className={className} tone={tone}>
            Waiting for you
          </OldStateMark>
        ),
        `${tone} / ${className ?? "no class"}`
      );
    }
  }
});

test("StateMark with no tone is the plain-words mark with no dot", () => {
  assert.equal(
    renderToStaticMarkup(<StateMark>Idle</StateMark>),
    '<span class="rr-g-state" data-tone="none"><span>Idle</span></span>'
  );
});
