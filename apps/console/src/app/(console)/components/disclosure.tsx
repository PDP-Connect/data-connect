// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import { type ReactNode, useId, useState } from "react";
import { Button } from "./button.tsx";

/**
 * More of a page behind one quiet button, closed until asked for. The content stays in the page, hidden, so it is
 * there when the button is pressed. The page may hold it open (`open`, with `onToggle` to hear the person's
 * presses): a form with a result to act on does not fold away.
 */
export function Disclosure({
  children,
  label,
  onToggle,
  open,
}: {
  children: ReactNode;
  label: string;
  onToggle?: (open: boolean) => void;
  open?: boolean;
}) {
  const [asked, setAsked] = useState(false);
  const shown = open ?? asked;
  const id = useId();
  return (
    <div className="rr-g-stack">
      <Button
        aria-controls={id}
        aria-expanded={shown}
        onClick={() => {
          setAsked(!shown);
          onToggle?.(!shown);
        }}
        tone="quiet"
      >
        {label}
      </Button>
      <div hidden={!shown} id={id}>
        {children}
      </div>
    </div>
  );
}
