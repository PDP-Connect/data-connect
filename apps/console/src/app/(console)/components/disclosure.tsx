// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import { type ReactNode, useId, useState } from "react";
import { Button } from "./button.tsx";
import styles from "./disclosure.module.css";

/**
 * More of a page behind one button with a marker (the same fold as the approval page's "What happens to data it has
 * read"), closed until asked for. The content stays in the page, hidden, so it is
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
        className={styles.toggle}
        tone="link"
      >
        <span aria-hidden="true" className={styles.chevron} data-open={shown} />
        {label}
      </Button>
      <div hidden={!shown} id={id}>
        {children}
      </div>
    </div>
  );
}
