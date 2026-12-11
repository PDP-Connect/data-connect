// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The one filter or sort pill (GRAMMAR.md 5): a chip showing the chosen option that opens a short
 * list of links. Each option is a link that applies at once, so the choice survives a portaled
 * popup (an input inside it would not be part of any surrounding form). No hooks: server and
 * client components both draw it.
 */

import { IcPopover, IcPopoverPopup, IcPopoverTrigger } from "@pdpp/brand-react";
import { Row } from "./row.tsx";

export interface FilterPillOption {
  /** Where choosing this option goes. */
  href: string;
  label: string;
  selected: boolean;
}

export function FilterPill({
  label,
  options,
  fallbackLabel,
}: {
  /** What the pill filters or sorts by ("Data source", "Sort"); read out with the chosen option. */
  label: string;
  options: readonly FilterPillOption[];
  /** Shown when no option is selected. Defaults to the label. */
  fallbackLabel?: string;
}) {
  const selectedLabel = options.find((option) => option.selected)?.label ?? fallbackLabel ?? label;
  return (
    <IcPopover>
      <IcPopoverTrigger aria-label={`${label}: ${selectedLabel}`} className="rr-g-chip" type="button">
        <span className="truncate">{selectedLabel}</span>
        <span aria-hidden="true" className="text-muted-foreground">⌄</span>
      </IcPopoverTrigger>
      <IcPopoverPopup
        aria-label={label === "Sort" ? "Sort by" : `Filter by ${label.toLowerCase()}`}
        className="max-h-[min(24rem,calc(100vh-2rem))] w-[min(20rem,calc(100vw-2rem))] overflow-y-auto"
      >
        <ul>
          {options.map((option) => (
            <li key={option.href}>
              <Row
                aria-current={option.selected ? "true" : undefined}
                href={option.href}
                mark={<span aria-hidden="true">{option.selected ? "✓" : ""}</span>}
                name={option.label}
                scroll={false}
                showChevron={false}
              />
            </li>
          ))}
        </ul>
      </IcPopoverPopup>
    </IcPopover>
  );
}
