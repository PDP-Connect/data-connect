"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Copies a command. It says "Copied" for a moment, in words, so the change is not carried by colour alone.
// When the browser refuses, it says so: a press that does nothing looks like a copy.

import { useRef, useState } from "react";

export function CopyButton({ className, text }: { className: string; text: string }) {
  const [label, setLabel] = useState("Copy");
  const reset = useRef<number>(undefined);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setLabel("Copied");
    } catch {
      setLabel("Couldn’t copy");
    }
    // A second press starts the moment again.
    window.clearTimeout(reset.current);
    reset.current = window.setTimeout(() => setLabel("Copy"), 1600);
  };
  return (
    <button aria-live="polite" className={className} onClick={copy} type="button">
      {label}
    </button>
  );
}
