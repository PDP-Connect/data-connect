"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { PendingSubmit } from "@pdpp/brand-react/pending-submit";
import { buttonClass, type ButtonProps } from "./button.tsx";

export function PendingButton({ size, tone = "filled", className, pendingLabel, ...props }: ButtonProps & { pendingLabel?: string }) {
  return <PendingSubmit {...props} data-slot="button" data-tone={tone} pendingLabel={pendingLabel} className={buttonClass({ size, tone, className })} />;
}
