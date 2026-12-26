"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { IcSelect } from "@pdpp/brand-react";
import { MANUAL_SCHEDULE_WORDS } from "../lib/source-status-words.ts";

const MANUAL = "manual";

/** Select a cadence for one data source. The owner of the state applies the change. */
export function SourceCadenceControl({
  choices, disabled, name, seconds, onSelect,
}: {
  choices: readonly { seconds: number; label: string }[];
  disabled?: boolean;
  name: string;
  seconds: number | null;
  onSelect: (seconds: number | null) => void;
}) {
  return (
    <IcSelect
      aria-label={`How often ${name} syncs`}
      wrapperClassName="rr-g-inline"
      disabled={disabled}
      value={seconds === null ? MANUAL : String(seconds)}
      onValueChange={(value) => {
        if (value === MANUAL) onSelect(null);
        else {
          const choice = choices.find((option) => String(option.seconds) === value);
          if (choice) onSelect(choice.seconds);
        }
      }}
      options={[
        ...choices.map((choice) => ({ value: String(choice.seconds), label: choice.label })),
        { value: MANUAL, label: MANUAL_SCHEDULE_WORDS },
      ]}
    />
  );
}
