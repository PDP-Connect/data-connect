"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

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
    <select
      aria-label={`How often ${name} syncs`}
      className="rr-g-inline"
      disabled={disabled}
      value={seconds === null ? MANUAL : String(seconds)}
      onChange={(event) => {
        const value = event.currentTarget.value;
        if (value === MANUAL) onSelect(null);
        else {
          const choice = choices.find((option) => String(option.seconds) === value);
          if (choice) onSelect(choice.seconds);
        }
      }}
    >
      {choices.map((choice) => (
        <option key={choice.seconds} value={String(choice.seconds)}>{choice.label}</option>
      ))}
      <option value={MANUAL}>Only when I press Sync now</option>
    </select>
  );
}
