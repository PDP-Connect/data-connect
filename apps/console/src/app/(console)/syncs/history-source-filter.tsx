// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { IcPopover, IcPopoverPopup, IcPopoverTrigger } from "@pdpp/brand-react";
import { Row } from "../components/row.tsx";
import { historyHref } from "../history/day-cut.ts";
/** One filterable/pageable option for a recent-syncs filter control. */
export interface RecentSyncsFilterOption {
  label: string;
  value: string;
}

const RECENT_SYNCS_PATH = "/syncs";

export function recentSyncsHref(
  params: Readonly<Record<string, string | undefined>>,
  overrides: Record<string, string | undefined>
): string {
  const merged: Record<string, string | undefined> = { ...params, ...overrides };
  const qs = Object.entries(merged)
    .flatMap(([k, v]) => (v === undefined || v === "" ? [] : [`${encodeURIComponent(k)}=${encodeURIComponent(v)}`]))
    .join("&");
  return qs ? `${RECENT_SYNCS_PATH}?${qs}` : RECENT_SYNCS_PATH;
}

export function recentSyncsFilterHref(
  params: Readonly<Record<string, string | undefined>>,
  name: "connector_id" | "status",
  value: string
): string {
  return recentSyncsHref(params, { [name]: value === "" ? undefined : value, run_cursor: undefined });
}

export function RecentSyncsFilterPopover({
  path,
  currentValue,
  label,
  name,
  options,
  params,
}: {
  path?: string;
  currentValue: string;
  label: string;
  name: "connector_id" | "status" | "connection_id" | "app";
  options: readonly RecentSyncsFilterOption[];
  params: Readonly<Record<string, string | undefined>>;
}) {
  const selectedLabel = options.find((option) => option.value === currentValue)?.label ?? label;
  return (
    <IcPopover>
      <IcPopoverTrigger
        aria-label={`${label}: ${selectedLabel}`}
        className="rr-g-chip"
        type="button"
      >
        <span className="truncate">{selectedLabel}</span>
        <span aria-hidden="true" className="text-muted-foreground">⌄</span>
      </IcPopoverTrigger>
      <IcPopoverPopup
        aria-label={`Filter by ${label.toLowerCase()}`}
        className="max-h-[min(24rem,calc(100vh-2rem))] w-[min(20rem,calc(100vw-2rem))] overflow-y-auto"
      >
        <ul>
          {options.map((option) => {
            const selected = option.value === currentValue;
            return (
              <li key={option.value}>
                <Row
                  aria-current={selected ? "true" : undefined}
                  href={path ? historyHref(path, { ...params, before: undefined, cursor: undefined }, { [name]: option.value || undefined }) : recentSyncsFilterHref(params, name as "connector_id" | "status", option.value)}
                  mark={<span aria-hidden="true">{selected ? "✓" : ""}</span>}
                  name={option.label}
                  showChevron={false}
                />
              </li>
            );
          })}
        </ul>
      </IcPopoverPopup>
    </IcPopover>
  );
}
