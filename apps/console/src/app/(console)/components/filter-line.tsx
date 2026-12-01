// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { IcSelect } from "@pdpp/brand-react";
import Link from "next/link";
import { PendingButton } from "./pending-button.tsx";

export type FilterField =
  | { kind: "search"; name: string; label: string; placeholder: string; value?: string | undefined }
  | { kind: "select"; name: string; label: string; placeholder: string; value?: string | undefined; options: readonly { label: string; value: string }[] };

/**
 * One line of filters over a technical list: each field, then a single Apply (and Clear when
 * something is set). A plain GET form, so the filtered list has its own address. `keep` carries
 * address parts the filters must not drop (for example a demo flag).
 */
export function FilterLine({
  action,
  clearHref,
  fields,
  keep,
}: {
  action: string;
  clearHref: string;
  fields: readonly FilterField[];
  keep?: Record<string, string | undefined>;
}) {
  const active = fields.some((field) => field.value);
  return (
    <form action={action} className="rr-s-filter-line" method="get">
      {Object.entries(keep ?? {}).map(([name, value]) => (value ? <input key={name} name={name} type="hidden" value={value} /> : null))}
      {fields.map((field) => (
        <label className="rr-s-filter-line__field" key={field.name}>
          <span className="rr-s-filter-line__label">{field.label}</span>
          {field.kind === "search" ? (
            <input className="rr-s-filter__input" defaultValue={field.value ?? ""} name={field.name} placeholder={field.placeholder} type="search" />
          ) : (
            <IcSelect defaultValue={field.value ?? ""} name={field.name} options={field.options} placeholder={field.placeholder} />
          )}
        </label>
      ))}
      <PendingButton pendingLabel="Working…" tone="outlined" type="submit">
        Apply
      </PendingButton>
      {active ? <Link href={clearHref}>Clear</Link> : null}
    </form>
  );
}
