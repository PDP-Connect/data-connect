// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";

/**
 * The one on/off switch, for a row's trailing slot (`control` in ./row.tsx). A native button with
 * `role="switch"`, so Space and Enter work and a screen reader says its name and whether it is on.
 * It takes no styling or size: the track and knob come from the `rr-g-switch` role in grammar.css.
 */
export function Switch({ checked, disabled = false, id, label, onChange }: {
  checked: boolean;
  disabled?: boolean;
  /** Associates this button with the row label when the row is clickable. */
  id?: string;
  /** What the switch turns on or off, in the person's words; read out by a screen reader. */
  label: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      aria-checked={checked}
      aria-label={label}
      className="rr-g-switch"
      disabled={disabled}
      id={id}
      onClick={() => onChange(!checked)}
      role="switch"
      type="button"
    />
  );
}
