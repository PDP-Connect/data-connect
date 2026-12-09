// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readStoredTime } from "@pdpp/display/date-words";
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
  language: string,
): string {
  const today = personDay(now, zone);
  const render = (value: string | null | undefined) => {
    if (!value) return null;
    const read = readStoredTime(value);
    if (read.kind === "unreadable" || (read.kind === "instant" && read.ms > now)) return null;
    return { date: personDate(value, zone, language, now), today: personDay(value, zone) === today };
  };
  const created = render(device.created_at);
  const used = render(device.last_used_at);
  return [created && `Added ${created.date}`, used && `last used ${used.today ? "today" : used.date}`].filter(Boolean).join(" · ");
}
