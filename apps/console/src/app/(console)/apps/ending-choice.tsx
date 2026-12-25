"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { approvalEndingLines, approvalEndingTerms, approvalEndingWords } from "@pdpp/display";
import type { EndingDisposition } from "../lib/ref-client.ts";
import type { EndingTerms } from "./ending-disposition.ts";

/** What the short line under each answer says about the access that stays, when some does. */
export type EndingLines = NonNullable<Parameters<typeof approvalEndingLines>[0]>;

/**
 * "What happens to any data it already has?" Asked before access ends, with neither answer chosen. Each answer says in
 * one line what it does; the full terms of the one the person picks open under it, before the button works.
 */
export function EndingChoice({
  app,
  id,
  onChange,
  retention = [],
  value,
  name = "pdpp_disposition",
  legend,
  statements,
  lines: lineWords,
}: {
  app: string;
  id: string;
  onChange: (value: EndingDisposition) => void;
  /** What the app says about how long it keeps data. Not needed with `statements`, which hold it. */
  retention?: readonly string[];
  value: EndingDisposition | null;
  name?: string;
  legend?: string;
  statements?: EndingTerms;
  lines?: EndingLines;
}) {
  const terms = statements ?? approvalEndingTerms(app, retention);
  const lines = approvalEndingLines(lineWords);
  return (
    <fieldset className="rr-g-stack">
      <legend>{legend ?? approvalEndingWords.question(app)}</legend>
      {(["keep", "delete"] as const).map((choice) => (
        <div key={choice}>
          <label className="rr-g-check">
            <input
              aria-labelledby={`${id}-${choice}-name`}
              aria-describedby={value === choice ? `${id}-${choice} ${id}-${choice}-terms` : `${id}-${choice}`}
              checked={value === choice}
              data-ending-choice={choice}
              name={name}
              onChange={() => onChange(choice)}
              required
              type="radio"
              value={choice}
            />
            <span>
              <span id={`${id}-${choice}-name`}>{approvalEndingWords[choice]}</span>
              <span className="rr-g-second block" id={`${id}-${choice}`}>{lines[choice]}</span>
            </span>
          </label>
          {/* Always on the page, so a screen reader reads the terms when they open. */}
          <div aria-live="polite">
            {value === choice ? (
              <div className="rr-g-prose rr-g-second" data-ending-terms={choice} id={`${id}-${choice}-terms`}>
                {terms[choice].map((term) => (
                  <p key={term}>{term}</p>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      ))}
    </fieldset>
  );
}
