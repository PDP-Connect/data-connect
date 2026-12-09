// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";

/**
 * A value the person copies (GRAMMAR.md 5): the value in tabular type, a small "Copy" inside the
 * field at the right. Not a box with a full-width button. The copy says what happened, including
 * when it could not (settings/copy-text.ts); the value is text, so it can also be
 * selected and copied by hand.
 */

import { useState } from "react";
import { type CopyOutcome, copyFailureLine, copyText } from "../settings/copy-text.ts";

export function useCopyFeedback(value: string) {
  const [outcome, setOutcome] = useState<CopyOutcome | null>(null);
  return {
    buttonLabel: outcome === "copied" ? "Copied" : "Copy",
    failure: outcome ? copyFailureLine(outcome) : null,
    copy: async () => setOutcome(await copyText(value)),
  };
}

/** `label` names the value ("Server address"); the button is "Copy server address" to a screen reader. */
export function CopyField({ value, label }: { value: string; label: string }) {
  const { buttonLabel, failure, copy } = useCopyFeedback(value);
  return (
    <span className="rr-g-copywrap">
      <span className="rr-g-copy">
        <code aria-label={label} className="rr-g-copy__value">{value}</code>
        <button aria-label={`Copy ${label.toLowerCase()}`} className="rr-g-copy__button" onClick={() => void copy()} type="button">
          {buttonLabel}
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
