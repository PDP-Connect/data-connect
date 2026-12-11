// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The filter box over a long list (Data sources, Apps): one search field whose label is for screen
 * readers and whose placeholder labels it on screen. The page owns the text and what it filters.
 */
export function FilterBox({
  id,
  label,
  placeholder,
  value,
  onChange,
  note,
}: {
  id: string;
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  /** One quiet line under the field (what the filter covers). */
  note?: string | undefined;
}) {
  return (
    <div className="rr-s-filter">
      <label className="sr-only" htmlFor={id}>{label}</label>
      <input
        autoComplete="off"
        className="rr-s-filter__input"
        id={id}
        onChange={(event) => onChange(event.currentTarget.value)}
        placeholder={placeholder}
        type="search"
        value={value}
      />
      {note ? <p className="rr-s-filter__note">{note}</p> : null}
    </div>
  );
}
