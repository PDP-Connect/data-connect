// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { cookies } from "next/headers";
import { DAY_COOKIE, TIME_ZONE_COOKIE, personOffset, personTimeZone, type PersonClock } from "./day-cut.ts";
export async function readPersonOffset(): Promise<number> {
  return personOffset((await cookies()).get(DAY_COOKIE)?.value);
}

export async function readPersonClock(): Promise<PersonClock> {
  const store = await cookies();
  return {
    offset: personOffset(store.get(DAY_COOKIE)?.value),
    timeZone: personTimeZone(store.get(TIME_ZONE_COOKIE)?.value),
  };
}
