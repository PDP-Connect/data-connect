"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Copies a command. It says "Copied" for a moment, in words, so the change is not carried by colour alone.

import { useState } from "react";

export function CopyButton({ className, text }: { className: string; text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await navigator.clipboard.writeText(text);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };
  return (
    <button aria-live="polite" className={className} onClick={copy} type="button">
      {copied ? "Copied" : "Copy"}
    </button>
  );
}
