// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { cookies, headers } from "next/headers";
import { DAY_COOKIE, TIME_ZONE_COOKIE, personDateSettings, personLanguage, personOffset, reportedPersonClock, zoneOfClock, type PersonClock, type PersonZone } from "./day-cut.ts";
import type { PersonDateSettings } from "./person-date-context.tsx";
export async function readPersonOffset(): Promise<number> {
  return personOffset((await cookies()).get(DAY_COOKIE)?.value);
}

export async function readReportedPersonClock(): Promise<PersonClock | null> {
  const store = await cookies();
  return reportedPersonClock(store.get(DAY_COOKIE)?.value, store.get(TIME_ZONE_COOKIE)?.value);
}
export async function readPersonClock(): Promise<PersonClock> {
  const store = await cookies();
  const offset = store.get(DAY_COOKIE)?.value;
  return reportedPersonClock(offset, store.get(TIME_ZONE_COOKIE)?.value) ?? { offset: personOffset(offset) };
}
/** The person's own zone on a server page: the browser's named zone from its cookie, else its offset. */
export async function readPersonZone(): Promise<PersonZone> {
  return zoneOfClock(await readPersonClock());
}
/** The language a server page writes dates in: the browser's own, from the request's Accept-Language header. */
export async function readPersonLanguage(): Promise<string> {
  return personLanguage((await headers()).get("accept-language"));
}
/** Language and zone together: the one pair every date on the page is written in, from the request alone. */
export async function readPersonDateSettings(): Promise<PersonDateSettings> {
  const [store, requestHeaders] = await Promise.all([cookies(), headers()]);
  return personDateSettings(requestHeaders.get("accept-language"), store.get(DAY_COOKIE)?.value, store.get(TIME_ZONE_COOKIE)?.value);
}
