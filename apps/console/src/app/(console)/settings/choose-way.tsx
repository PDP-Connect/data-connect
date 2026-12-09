"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { OpenExternalLink } from "../components/open-external-link.tsx";
import type { DataHome } from "../sources/add/data-home.ts";
import { useState } from "react";
import { type Blocks, type WayRow, type WayScope, wayList } from "./choose-way.ts";
import type { Inventory } from "./prepare-remote-access.ts";

type Capabilities = Parameters<typeof wayList>[1];

function MissingStep({ row }: { row: WayRow }) {
  if (!row.missing) return null;
  return (
    <span className="rr-g-text-small text-attention">
      {row.missing.text}
      {row.missing.link ? (
        <>
          {" "}
          <OpenExternalLink className="underline underline-offset-4" href={row.missing.link.href} rel="noreferrer" target="_blank">
            {row.missing.link.label} ↗
          </OpenExternalLink>
        </>
      ) : null}
    </span>
  );
}

/** One way, as a selectable card: the picked one is outlined and tinted, a way that cannot run says why. */
function WayChoice({ row, checked, onPick, disabled = false }: { row: WayRow; checked: boolean; disabled?: boolean; onPick: (providerId: string) => void }) {
  return (
    <label
      className={`grid cursor-pointer gap-1 border-b border-border/70 py-3  has-[input:focus-visible]:bg-muted ${checked ? "text-foreground" : "text-muted-foreground"} ${row.usable ? "" : "opacity-60"}`}
    >
      <span className="flex items-start gap-3">
        <input
          aria-label={row.title}
          checked={checked}
          className="mt-0.5 accent-primary"
          disabled={disabled || !row.usable}
          name="way"
          onChange={() => onPick(row.providerId)}
          type="radio"
          value={row.providerId}
        />
        <span className="grid gap-1">
          <span className="rr-g-text-body font-medium">{row.title}</span>
          {row.line || row.portNote ? <span className="pdpp-caption">{[row.line, row.portNote].filter(Boolean).join(" ")}</span> : null}
        </span>
      </span>
      <MissingStep row={row} />
    </label>
  );
}

/** Three ways up front, in a fixed order; every other way sits under "More ways" on this page. */
export function WaysList({ home, inventory, capabilities, blocks, pickedId, disabled, onPick, assistant, assistantReach }: {
  home: DataHome; inventory: Inventory; capabilities: Capabilities; blocks: Blocks; pickedId: string | null; disabled: boolean; onPick: (providerId: string) => void;
  assistant?: string;
} & WayScope) {
  const { featured, more } = wayList(inventory, capabilities, { blocks, home, assistant, assistantReach });
  const [expanded, setExpanded] = useState(false);
  const pickedInMore = more.some((row) => row.providerId === pickedId);
  const choice = (row: WayRow) => <WayChoice key={row.providerId} row={row} disabled={disabled} checked={pickedId === row.providerId} onPick={onPick} />;
  return (
    <fieldset aria-label="Choose a way" className="grid gap-1" disabled={disabled}>
      <legend className="rr-g-text-body">Choose a way</legend>
      {featured.map(choice)}
      {more.length > 0 ? (
        <details open={expanded || pickedInMore} onToggle={(event) => setExpanded(event.currentTarget.open)}>
          <summary className="rr-g-text-body cursor-pointer py-3 text-muted-foreground">{assistantReach === "internet" ? "Other ways" : "More ways"}</summary>
          {more.map(choice)}
        </details>
      ) : null}
    </fieldset>
  );
}
