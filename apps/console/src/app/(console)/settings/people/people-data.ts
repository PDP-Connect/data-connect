// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import "server-only";

import { notFound } from "next/navigation";
import type { projectRoute } from "pdpp-reference-implementation/reachability-projection";
import { addressReach } from "../../connect/remote-access.ts";
import { requireDashboardAccess } from "../../lib/dashboard-access.ts";
import { redirectToOwnerLogin } from "../../lib/login-redirect.ts";
import { getAsInternalUrl, withOwnerSessionCookie } from "../../lib/owner-token.ts";
import { forwardReachability } from "../reachability-forward.ts";
import { hasCurrentRouteProof } from "../route-display.ts";
import { isManagedDesktopHost } from "../settings-host.ts";
import { firstInviteState, PEOPLE_PATH, peopleRoster, peopleStorage, STORAGE_PATH } from "./people-model.ts";

export async function requestPeople(path: string, body?: object): Promise<Response> {
  try {
    return await fetch(
      `${getAsInternalUrl()}${path}`,
      await withOwnerSessionCookie({
        cache: "no-store",
        redirect: "error",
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
  await requireDashboardAccess(PEOPLE_PATH);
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

/** The admin's Storage page. Anyone else gets "Page not found", as on People. */
export async function loadStorage() {
  await requireDashboardAccess(STORAGE_PATH);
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

// On a desktop, the listener can be loopback-only even after a separate
// public route has been verified. Use the same address proof as Remote access.
export async function peopleInviteTarget() {
  if (!isManagedDesktopHost(null)) {
    return { kind: "server" as const };
  }
  const configured = URL.parse(process.env.PDPP_REFERENCE_ORIGIN ?? "");
  if (configured && addressReach(configured.origin).kind === "private-network") {
    if (!configured.port && process.env.PORT) {
      configured.port = process.env.PORT;
    }
    return { kind: "desktop" as const, origin: configured.origin, outside: false };
  }
  if (configured?.protocol === "https:" && addressReach(configured.origin).kind === "public") {
    return { kind: "desktop" as const, origin: configured.origin, outside: true };
  }
  const { result } = await forwardReachability("/state");
  if (result.ok) {
    const routes = (result.data as { routes?: ReturnType<typeof projectRoute>[] } | undefined)?.routes;
    const route = routes?.find(
      (candidate) =>
        candidate.origin &&
        candidate.presentation?.label === "Verified" &&
        hasCurrentRouteProof(candidate) &&
        candidate.verification.vantage === "public" &&
        addressReach(candidate.origin).kind === "public"
    );
    if (route?.origin) {
      return { kind: "desktop" as const, origin: route.origin, outside: true };
    }
  }
  return { kind: "unavailable" as const };
}
