// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ComponentPropsWithoutRef } from "react";
import { forwardRef } from "react";

/** Native selection; Field owns the surrounding label and hint when present. */
export const SelectInput = forwardRef<HTMLSelectElement, ComponentPropsWithoutRef<"select">>(
  function SelectInput(props, ref) {
    return <select {...props} ref={ref} />;
  }
);
