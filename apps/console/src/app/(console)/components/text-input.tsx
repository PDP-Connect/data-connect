// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ComponentPropsWithoutRef } from "react";
import { forwardRef } from "react";

/** Put labelled form inputs inside Field; search inputs keep the shared filter style. */
export const TextInput = forwardRef<HTMLInputElement, ComponentPropsWithoutRef<"input">>(function TextInput(
  { className, type, ...props },
  ref
) {
  return (
    <input
      {...props}
      className={className ?? (type === "search" ? "rr-s-filter__input" : undefined)}
      ref={ref}
      type={type}
    />
  );
});
