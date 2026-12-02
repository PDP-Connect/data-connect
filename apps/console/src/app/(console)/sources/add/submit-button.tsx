"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { buttonClass } from "../../components/button.tsx";
import { type ReactNode } from "react";
import { PendingSubmit } from "@pdpp/brand-react/pending-submit";

/**
 * The one submit button of a connect form. It disables itself and says it is busy once pressed,
 * for a server action (form status) and for a plain POST (the press itself), so a second press
 * cannot start a second sign-in.
 */
export function SubmitButton({ children }: { children: ReactNode }) {
  return (
    <PendingSubmit
      className={buttonClass({ size: "large", tone: "filled" })}
    >
      {children}
    </PendingSubmit>
  );
}
