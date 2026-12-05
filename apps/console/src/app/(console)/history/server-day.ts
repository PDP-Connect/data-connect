// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { cookies } from "next/headers";
import { DAY_COOKIE, TIME_ZONE_COOKIE, personOffset, reportedPersonClock, zoneOfClock, type PersonClock, type PersonZone } from "./day-cut.ts";
export async function readPersonOffset(): Promise<number> {
  return personOffset((await cookies()).get(DAY_COOKIE)?.value);
}

export async function readReportedPersonClock(): Promise<PersonClock | null> {
  const store = await cookies();
  return reportedPersonClock(store.get(DAY_COOKIE)?.value, store.get(TIME_ZONE_COOKIE)?.value);
}
export async function readPersonClock(): Promise<PersonClock> {
  return (await readReportedPersonClock()) ?? { offset: personOffset(undefined) };
}
/** The person's own zone on a server page: the browser's named zone from its cookie, else its offset. */
export async function readPersonZone(): Promise<PersonZone> {
  return zoneOfClock(await readPersonClock());
}
