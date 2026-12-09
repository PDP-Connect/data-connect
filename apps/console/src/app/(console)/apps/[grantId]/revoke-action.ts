"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { APP_ACCESS_REMOVAL_FAILED } from "../app-action-words.ts";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getAsInternalUrl, getOwnerToken, referenceFetch } from "../../lib/owner-token.ts";
import { requireDashboardAccess } from "../../lib/dashboard-access.ts";
import { getGrantPackage, getGrantTimeline, listAppAccess, revokeGrantPackage } from "../../lib/ref-client.ts";

function asString(value: FormDataEntryValue | null): string {
  return typeof value === "string" ? value.trim() : "";
}

function returnPath(value: string): string {
  if (value === "/connect-an-app") return value;
  return /^\/apps\/[^/?#]+$/.test(value) ? value : "/apps";
}

function formIds(formData: FormData, name: string): string[] {
  return [...new Set(formData.getAll(name).map((value) => (typeof value === "string" ? value.trim() : "")).filter(Boolean))];
}

function errorPath(path: string): string {
  return `${path}${path.includes("?") ? "&" : "?"}remove_error=${encodeURIComponent(APP_ACCESS_REMOVAL_FAILED)}`;
}

export async function revokeGrantAccessAction(formData: FormData) {
  const path = returnPath(asString(formData.get("return_to")));
  await requireDashboardAccess(path);
  // A whole app can hold access inside packages: those are removed through the
  // package revoke, which also ends the package and its tokens. Access outside
  // a package is removed one by one through the per-access revoke.
  const packageIds = formIds(formData, "package_id");
  const grantIds = formIds(formData, "grant_id");
  if (asString(formData.get("confirm_revoke")) !== "yes" || (grantIds.length === 0 && packageIds.length === 0)) {
    redirect(path);
  }

  try {
    const signal = AbortSignal.timeout(5_000);
    for (const packageId of packageIds) {
      if (!await getGrantPackage(packageId, signal)) return { message: "That access was already removed." };
    }
    if (grantIds.length) {
      for (const grantId of grantIds) await getGrantTimeline(grantId, { limit: 1, signal });
      // Timelines can be missing or outlive a grant. The access list reads the
      // owner's grants from storage and can establish whether each still exists.
      const access = await listAppAccess(signal);
      const existing = new Set(access.data.flatMap((app) => app.sources.flatMap((source) => source.grant_ids)));
      if (grantIds.some((grantId) => !existing.has(grantId))) {
        return { message: "That access was already removed." };
      }
    }
  } catch {
    return { message: APP_ACCESS_REMOVAL_FAILED };
  }

  try {
    for (const packageId of packageIds) {
      // One removal at a time, so a failure stops the rest.
      await revokeGrantPackage(packageId);
    }
    const token = grantIds.length ? await getOwnerToken() : "";
    for (const grantId of grantIds) {
      const response = await referenceFetch(
        `${getAsInternalUrl()}/grants/${encodeURIComponent(grantId)}/revoke`,
        {
          body: "{}",
          cache: "no-store",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          method: "POST",
        }
      );
      if (!response.ok) throw new Error("revoke failed");
    }
  } catch {
    redirect(errorPath(path));
  }

  revalidatePath("/apps");
  revalidatePath("/connect-an-app");
  redirect(`${path}${path.includes("?") ? "&" : "?"}access_removed=yes`);
}
