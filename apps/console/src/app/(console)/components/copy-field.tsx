// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";

/**
 * A value the person copies (GRAMMAR.md 5): the value in tabular type, a small "Copy" inside the
 * field at the right. Not a box with a full-width button. The copy says what happened, including
 * when it could not (settings/copy-text.ts); the value is a read-only field, so it can also be
 * selected and copied by hand.
 */

import { useState } from "react";
import { type CopyOutcome, copyFailureLine, copyText } from "../settings/copy-text.ts";

/** `label` names the value ("Server address"); the button is "Copy server address" to a screen reader. */
export function CopyField({ value, label }: { value: string; label: string }) {
  const [outcome, setOutcome] = useState<CopyOutcome | null>(null);
  const failure = outcome ? copyFailureLine(outcome) : null;
  return (
    <span className="rr-g-copywrap">
      <span className="rr-g-copy">
        <input aria-label={label} className="rr-g-copy__value" onFocus={(event) => event.currentTarget.select()} readOnly value={value} />
        <button aria-label={`Copy ${label.toLowerCase()}`} className="rr-g-copy__button" onClick={() => void copyText(value).then(setOutcome)} type="button">
          {outcome === "copied" ? "Copied" : "Copy"}
        </button>
      </span>
      {failure ? (
        <span className="rr-g-copy__status" role="status">
          {failure}
        </span>
      ) : null}
    </span>
  );
}
