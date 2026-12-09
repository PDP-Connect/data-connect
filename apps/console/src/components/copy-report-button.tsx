"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { Button } from "../app/(console)/components/button.tsx";
import { useState } from "react";

export function CopyReportButton({ report, className }: { report: string | (() => string); className?: string }) {
  const [copied, setCopied] = useState(false);
  const [failedReport, setFailedReport] = useState<string | null>(null);
  const copy = async () => {
    const text = typeof report === "function" ? report() : report;
    try {
      await navigator.clipboard.writeText(text);
      setFailedReport(null);
      setCopied(true);
    } catch {
      setCopied(false);
      setFailedReport(text);
    }
  };

  return (
    <div>
      <Button tone="link" className={className} onClick={() => void copy()} type="button">
        {copied ? "Copied" : "Copy report"}
      </Button>
      {failedReport !== null ? (
        <div role="status">
          <p>Couldn’t copy. Select the report below and copy it.</p>
          <pre className="select-text whitespace-pre-wrap" tabIndex={0}>
            {failedReport}
          </pre>
        </div>
      ) : null}
    </div>
  );
}
