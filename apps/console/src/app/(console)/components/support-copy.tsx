"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { DATACONNECT_PRODUCT_IDENTITY } from "@pdpp/brand-react/product-identity";
import { useId, useState } from "react";
import { type CopyOutcome, copyFailureLine, copyText } from "../settings/copy-text.ts";
import { Button } from "./button.tsx";
import { type SupportKind, buildSupportClipboard } from "./support-details.ts";

/** The last press: what happened and, when the copy did not happen, the very text it tried to copy. */
type Attempt = { outcome: "idle" } | { outcome: "copied" } | { outcome: Exclude<CopyOutcome, "copied">; report: string };

/**
 * Takes a kind and an error id, never text: see support-details.ts. When the clipboard is missing or refuses, the
 * report built for that press (with its time) stays on the page in a read-only field, to select and copy by hand.
 */
export function SupportCopy({ kind, digest, tone = "outlined" }: { kind: SupportKind; digest?: string | undefined; tone?: "outlined" | "quiet" }) {
  const [attempt, setAttempt] = useState<Attempt>({ outcome: "idle" });
  const fieldId = useId();
  async function copy() {
    const report = buildSupportClipboard({ kind, digest, pathname: window.location.pathname, version: DATACONNECT_PRODUCT_IDENTITY.version });
    const outcome = await copyText(report);
    setAttempt(outcome === "copied" ? { outcome } : { outcome, report });
  }
  return (
    <div className="grid min-w-0 max-w-full justify-items-start gap-1">
      <Button tone={tone} onClick={copy}>{attempt.outcome === "copied" ? "Copied" : "Copy details for support"}</Button>
      {/* Always on the page, so a reader hears the line when it appears. */}
      <p data-testid="support-copy-status" role="status">
        {attempt.outcome === "unavailable" || attempt.outcome === "failed" ? copyFailureLine(attempt.outcome) : null}
      </p>
      {attempt.outcome === "unavailable" || attempt.outcome === "failed" ? (
        <>
          <label className="pdpp-caption text-muted-foreground" htmlFor={fieldId}>Details for support</label>
          <textarea
            className="w-full min-w-0 max-w-xl resize-none break-all rounded-md border border-border bg-background p-2 font-mono text-sm"
            id={fieldId}
            onFocus={(event) => event.currentTarget.select()}
            readOnly
            rows={4}
            spellCheck={false}
            value={attempt.report}
          />
        </>
      ) : null}
    </div>
  );
}
