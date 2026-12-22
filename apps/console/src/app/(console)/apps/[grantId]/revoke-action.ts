"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { APP_ACCESS_REMOVAL_FAILED, APP_ACCESS_REMOVAL_PARTIAL } from "../app-action-words.ts";
import { ENDING_CHOICE_NEEDED, endingDisposition } from "../ending-disposition.ts";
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

function errorPath(path: string, message: string = APP_ACCESS_REMOVAL_FAILED): string {
  return `${path}${path.includes("?") ? "&" : "?"}remove_error=${encodeURIComponent(message)}`;
}

export async function revokeGrantAccessAction(formData: FormData) {
  const path = returnPath(asString(formData.get("return_to")));
  await requireDashboardAccess(path);
  // A whole app can hold access inside packages: those are removed through the
  // package revoke, which also ends the package and its tokens. Access outside
  // a package is removed one by one through the per-access revoke.
  const packageIds = formIds(formData, "package_id");
  const grantIds = formIds(formData, "grant_id");
  const disposition = endingDisposition(formData);
  if (asString(formData.get("confirm_revoke")) !== "yes" || (grantIds.length === 0 && packageIds.length === 0)) {
    redirect(path);
  }

  if (disposition === null) return { message: ENDING_CHOICE_NEEDED };

  // A retry resubmits the whole removal, including parts an earlier try
  // already removed. A missing package or grant is already done, not a
  // reason to stop: keep only what still exists, and say "already removed"
  // only when nothing in the submission still exists.
  const livePackageIds: string[] = [];
  let liveGrantIds: string[] = [];
  try {
    const signal = AbortSignal.timeout(5_000);
    for (const packageId of packageIds) {
      if (await getGrantPackage(packageId, signal)) livePackageIds.push(packageId);
    }
    if (grantIds.length) {
      for (const grantId of grantIds) await getGrantTimeline(grantId, { limit: 1, signal });
      // Timelines can be missing or outlive a grant. The access list reads the
      // owner's grants from storage and can establish whether each still exists.
      const access = await listAppAccess(signal);
      const existing = new Set(access.data.flatMap((app) => app.sources.flatMap((source) => source.grant_ids)));
      liveGrantIds = grantIds.filter((grantId) => existing.has(grantId));
    }
  } catch {
    return { message: APP_ACCESS_REMOVAL_FAILED };
  }
  if (livePackageIds.length === 0 && liveGrantIds.length === 0) {
    return { message: "That access was already removed." };
  }

  // Attempt every live removal, even after one fails, so a retry has as
  // little as possible left to finish. Partial success is reported
  // distinctly from total failure.
  let removed = 0;
  let failed = 0;
  for (const packageId of livePackageIds) {
    try {
      await revokeGrantPackage(packageId, disposition);
      removed += 1;
    } catch {
      failed += 1;
    }
  }
  if (liveGrantIds.length) {
    let token = "";
    try {
      token = await getOwnerToken();
    } catch {
      failed += liveGrantIds.length;
      liveGrantIds = [];
    }
    for (const grantId of liveGrantIds) {
      try {
        const response = await referenceFetch(
          `${getAsInternalUrl()}/grants/${encodeURIComponent(grantId)}/revoke`,
          {
            body: JSON.stringify({ pdpp_disposition: disposition }),
            cache: "no-store",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            method: "POST",
          }
        );
        if (!response.ok) throw new Error("revoke failed");
        removed += 1;
      } catch {
        failed += 1;
      }
    }
  }
  if (failed > 0) {
    // Whatever was removed must not still be listed on the return page.
    revalidatePath("/apps");
    revalidatePath("/connect-an-app");
    redirect(errorPath(path, removed > 0 ? APP_ACCESS_REMOVAL_PARTIAL : APP_ACCESS_REMOVAL_FAILED));
  }

  revalidatePath("/apps");
  revalidatePath("/connect-an-app");
  redirect(`${path}${path.includes("?") ? "&" : "?"}access_removed=yes`);
}
