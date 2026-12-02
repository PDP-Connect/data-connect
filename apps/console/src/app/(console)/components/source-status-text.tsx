// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { SourceStatusTone, SourceStatusWords } from "../lib/source-status-words.ts";
import { StateMark, type StateTone } from "./state-mark.tsx";

/**
 * The status words of one data source, in the tone the wording function chose.
 * Home, the data sources list and the data source page all draw status through
 * this component, so the same state reads and looks the same in all three.
 * It is drawn as a StateMark (GRAMMAR.md 6): a dot before the words for attention and accent.
 */
const TONE_CLASS: Record<SourceStatusTone, string> = {
  accent: "text-primary",
  attention: "font-medium text-attention",
  faint: "text-muted-foreground",
  plain: "text-muted-foreground",
};
const MARK_TONE: Record<SourceStatusTone, StateTone> = {
  accent: "accent",
  attention: "attention",
  faint: "none",
  plain: "none",
};

export function SourceStatusText({
  className,
  status,
  textSize = "small",
}: {
  className?: string;
  status: Pick<SourceStatusWords, "tone" | "words">;
  textSize?: "body" | "small";
}) {
  const textClass = textSize === "body" ? "rr-g-text-body" : "rr-g-text-small";
  return (
    <StateMark
      className={[textClass, "tabular-nums", TONE_CLASS[status.tone], className].filter(Boolean).join(" ")}
      tone={MARK_TONE[status.tone]}
    >
      {status.words}
    </StateMark>
  );
}
