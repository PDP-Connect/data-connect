// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { personDate, personDay, type PersonZone } from "../history/day-cut.ts";
import type { WebPushSubscriptionSummary } from "../lib/ref-client.ts";

/** A device's name with its dates, so two devices with the same name can be told apart where one is chosen. */
export function deviceNameWithDates(name: string, dates: string): string {
  return dates ? `${name}, ${dates}` : name;
}

export function webPushDeviceDates(
  device: Partial<Pick<WebPushSubscriptionSummary, "created_at" | "last_used_at">>,
  zone: PersonZone,
  now: number,
): string {
  const today = personDay(now, zone);
  const render = (value: string | null | undefined) => {
    const timestamp = value ? Date.parse(value) : Number.NaN;
    if (!Number.isFinite(timestamp) || timestamp > now) return null;
    const day = personDay(timestamp, zone);
    return { date: personDate(timestamp, zone, day.slice(0, 4) !== today.slice(0, 4)), today: day === today };
  };
  const created = render(device.created_at);
  const used = render(device.last_used_at);
  return [created && `Added ${created.date}`, used && `last used ${used.today ? "today" : used.date}`].filter(Boolean).join(" · ");
}
