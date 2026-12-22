"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { approvalEndingTerms, approvalEndingWords } from "@pdpp/display";
import type { EndingDisposition } from "../lib/ref-client.ts";

/**
 * "What happens to the data it already has?" Asked before access ends, with neither answer chosen, and with what
 * each answer means in full before the person decides.
 */
export function EndingChoice({
  app,
  id,
  onChange,
  retention,
  value,
}: {
  app: string;
  id: string;
  onChange: (value: EndingDisposition) => void;
  retention: readonly string[];
  value: EndingDisposition | null;
}) {
  const terms = approvalEndingTerms(app, retention);
  return (
    <fieldset className="rr-g-stack">
      <legend>{approvalEndingWords.question(app)}</legend>
      {(["keep", "delete"] as const).map((choice) => (
        <div key={choice}>
          <label className="flex min-h-11 items-center gap-2">
            <input
              aria-describedby={`${id}-${choice}`}
              checked={value === choice}
              data-ending-choice={choice}
              name="pdpp_disposition"
              onChange={() => onChange(choice)}
              required
              type="radio"
              value={choice}
            />
            {approvalEndingWords[choice]}
          </label>
          <ul className="rr-g-second list-disc pl-10" data-ending-terms={choice} id={`${id}-${choice}`}>
            {terms[choice].map((term) => (
              <li key={term}>{term}</li>
            ))}
          </ul>
        </div>
      ))}
    </fieldset>
  );
}
