// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import "server-only";

import { notFound } from "next/navigation";
import type { projectRoute } from "pdpp-reference-implementation/reachability-projection";
import { addressReach } from "../../connect/remote-access.ts";
import { redirectToOwnerLogin } from "../../lib/login-redirect.ts";
import { getAsInternalUrl, getReferencePublicOrigin, referenceFetch, withOwnerSessionCookie } from "../../lib/owner-token.ts";
import { forwardReachability } from "../reachability-forward.ts";
import { hasCurrentRouteProof } from "../route-display.ts";
import { isManagedDesktopHost } from "../settings-host.ts";
import { firstInviteState, PEOPLE_PATH, peopleRoster, peopleStorage, STORAGE_PATH } from "./people-model.ts";

/**
 * How long the console waits for the server on one people request. A little above the server's own
 * deadline for the people fence (15 s, plus the time to finish its COMMIT), so a server that has
 * stopped answering does not leave the page waiting.
 */
export const PEOPLE_REQUEST_DEADLINE_MS = 20_000;

export async function requestPeople(
  path: string,
  body?: object,
  deadlineMs: number = PEOPLE_REQUEST_DEADLINE_MS
): Promise<Response> {
  try {
    return await referenceFetch(
      `${getAsInternalUrl()}${path}`,
      await withOwnerSessionCookie({
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(deadlineMs),
        headers: body
          ? { Accept: "application/json", "Content-Type": "application/json" }
          : { Accept: "application/json" },
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      })
    );
  } catch {
    return new Response(null, { status: 503 });
  }
}

export async function loadPeople() {
  const [list, inviting] = await Promise.all([
    requestPeople("/owner/people?view=management"),
    requestPeople("/owner/people/first-invite"),
  ]);
  if (list.status === 401 || inviting.status === 401) {
    await redirectToOwnerLogin(PEOPLE_PATH);
  }
  if (list.status === 404) {
    notFound();
  }
  if (!(list.ok && inviting.ok)) {
    return null;
  }

  const [roster, firstInvite] = await Promise.all([
    list
      .json()
      .then((rows: unknown) => peopleRoster.safeParse(rows))
      .catch(() => null),
    inviting
      .json()
      .then((state: unknown) => firstInviteState.safeParse(state))
      .catch(() => null),
  ]);
  if (!(roster?.success && firstInvite?.success)) {
    return null;
  }
  return {
    roster: { ...roster.data, now: Math.floor(Date.now() / 1000) },
    firstInvite: firstInvite.data,
  };
}

/** The first-invite check as the admin's own page reads it, after the page's admin guard. A member's session gets a 404 and sees "not found". */
export async function loadFirstInvite(path: string) {
  const response = await requestPeople("/owner/people/first-invite");
  if (response.status === 401) {
    await redirectToOwnerLogin(path);
  }
  if (response.status === 404) {
    notFound();
  }
  if (!response.ok) {
    return null;
  }
  const state = firstInviteState.safeParse(await response.json().catch(() => null));
  return state.success ? state.data : null;
}

/** The admin's Storage page. Anyone else gets "Page not found", as on People. */
export async function loadStorage() {
  const list = await requestPeople("/owner/people?view=management");
  if (list.status === 401) {
    await redirectToOwnerLogin(STORAGE_PATH);
  }
  if (list.status === 404) {
    notFound();
  }
  if (!list.ok) {
    return null;
  }
  const storage = await list
    .json()
    .then((body: unknown) => peopleStorage.safeParse(body))
    .catch(() => null);
  return storage?.success ? storage.data : null;
}

/** An address another device can open, and whether it reaches past the local network. */
interface LinkAddress {
  readonly origin: string;
  readonly outside: boolean;
}

// On a desktop, the listener can be loopback-only even after a separate
// public route has been verified. Use the same address proof as Remote access.
/**
 * Every address another device can open now, best first. `all: false` stops at the first, which is all an
 * invitation needs; a help link needs them all, to find the one the person's browser used.
 */
async function linkAddresses({ all }: { all: boolean }): Promise<LinkAddress[]> {
  if (!isManagedDesktopHost(null)) {
    // A server's link uses the address this console is reached at. One that works only on this
    // computer (or no usable address) is a link nobody else can open, so none is made.
    const publicOrigin = await getReferencePublicOrigin();
    const reach = addressReach(publicOrigin).kind;
    const origin = URL.parse(publicOrigin)?.origin;
    return origin && (reach === "public" || reach === "private-network") ? [{ origin, outside: reach === "public" }] : [];
  }
  const found: LinkAddress[] = [];
  const configured = URL.parse(process.env.PDPP_REFERENCE_ORIGIN ?? "");
  if (configured && addressReach(configured.origin).kind === "private-network") {
    if (!configured.port && process.env.PORT) {
      configured.port = process.env.PORT;
    }
    found.push({ origin: configured.origin, outside: false });
  } else if (configured?.protocol === "https:" && addressReach(configured.origin).kind === "public") {
    found.push({ origin: configured.origin, outside: true });
  }
  if (found.length > 0 && !all) {
    return found;
  }
  const { result } = await forwardReachability("/state");
  if (result.ok) {
    const routes = (result.data as { routes?: ReturnType<typeof projectRoute>[] } | undefined)?.routes ?? [];
    for (const candidate of routes) {
      if (
        candidate.origin &&
        candidate.presentation?.label === "Verified" &&
        hasCurrentRouteProof(candidate) &&
        candidate.verification.vantage === "public" &&
        addressReach(candidate.origin).kind === "public"
      ) {
        found.push({ origin: candidate.origin, outside: true });
        if (!all) {
          break;
        }
      }
    }
  }
  return found;
}

export async function peopleInviteTarget() {
  const [first] = await linkAddresses({ all: false });
  if (!first) {
    return { kind: "unavailable" as const };
  }
  return isManagedDesktopHost(null)
    ? { kind: "desktop" as const, origin: first.origin, outside: first.outside }
    : { kind: "server" as const, outside: first.outside };
}

/** The addresses the server answers at now, for a help link: it is made only on the one the person's browser used. */
export async function helpLinkAddresses(): Promise<string[]> {
  return (await linkAddresses({ all: true })).map((address) => address.origin);
}

/** Where a link made for another device can be opened, when there is such an address. */
export type ReachableLinkTarget = Exclude<Awaited<ReturnType<typeof peopleInviteTarget>>, { kind: "unavailable" }>;
