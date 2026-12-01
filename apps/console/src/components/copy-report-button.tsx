"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";

export function CopyReportButton({ report, className }: { report: string | (() => string); className?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(typeof report === "function" ? report() : report);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  return (
    <button className={className} onClick={() => void copy()} type="button">
      {copied ? "Copied" : "Copy report"}
    </button>
  );
}
