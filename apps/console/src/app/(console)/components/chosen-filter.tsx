// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a list is narrowed to, as one chip: the words (wrapping, never cut), the control
 * that clears it at the right end, and, beside the chip, how many records that leaves when known.
 * The chip never wraps its clear control onto a second line.
 */

import { X } from "lucide-react";
import type { ReactNode } from "react";
import { SourceName } from "../../../components/source-name.tsx";

export function ChosenFilter({ count, onClear, words }: { count?: ReactNode; onClear: () => void; words: string }) {
  return (
    <div className="rr-g-chosen">
      <span className="rr-g-chip rr-g-chosen__chip">
        <span className="rr-g-chosen__words" title={words}><SourceName value={words} /></span>
        <button aria-label={`Clear filter: ${words}`} className="rr-g-chosen__clear" onClick={onClear} type="button">
          <X aria-hidden="true" />
        </button>
      </span>
      {count ? <span className="rr-g-second rr-g-chosen__count">{count}</span> : null}
    </div>
  );
}
