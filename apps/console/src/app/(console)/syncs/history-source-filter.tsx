// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { FilterPill } from "../components/filter-pill.tsx";
import { historyHref } from "../history/day-cut.ts";
/** One filterable/pageable option for a recent-syncs filter control. */
export interface RecentSyncsFilterOption {
  label: string;
  value: string;
}

const RECENT_SYNCS_PATH = "/sync-history";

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
  return (
    <FilterPill
      label={label}
      options={options.map((option) => ({
        href: path ? historyHref(path, { ...params, before: undefined, cursor: undefined }, { [name]: option.value || undefined }) : recentSyncsFilterHref(params, name as "connector_id" | "status", option.value),
        label: option.label,
        selected: option.value === currentValue,
      }))}
    />
  );
}
