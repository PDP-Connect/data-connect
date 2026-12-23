"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Server action for the operator-revoke affordance on
 * `/apps/packages/[packageId]`.
 *
 * The action re-verifies the owner session (per CVE-2025-29927 / Next.js
 * 2026 guidance, every Server Action MUST re-check its own gate), ends the
 * package's access grants through `/_ref/access-endings` with the owner's
 * answer for each one, and redirects back to the same detail page so the
 * operator sees them flip to `revoked`. Confirmation is enforced
 * server-side (`confirm_revoke=yes` in the form body); a scripted client
 * or curl request without the field round-trips back with a banner.
 *
 * Spec: openspec/changes/add-grant-package-operator-visibility/
 *       specs/reference-implementation-architecture/spec.md
 */

import { redirect } from "next/navigation";
import { ENDING_CHOICE_NEEDED, endingDisposition } from "../../ending-disposition.ts";
import { requireDashboardAccess } from "../../../lib/dashboard-access.ts";
import { endAccess, getGrantPackage } from "../../../lib/ref-client.ts";

function detailHref(packageId: string, params: Record<string, string> = {}): string {
  const sp = new URLSearchParams(params);
  const qs = sp.toString();
  const base = `/apps/grant-packages/${encodeURIComponent(packageId)}`;
  return qs ? `${base}?${qs}` : base;
}

function errorMessage(err: unknown): string {
  return err instanceof Error && err.message ? err.message : "Unexpected revoke action failure";
}

export async function revokePackageAction(formData: FormData): Promise<void | { message: string }> {
  const packageIdRaw = formData.get("package_id");
  const packageId = typeof packageIdRaw === "string" ? packageIdRaw.trim() : "";
  if (!packageId) {
    redirect("/apps/grant-packages");
  }

  await requireDashboardAccess(detailHref(packageId));

  const confirm = formData.get("confirm_revoke");
  if (typeof confirm !== "string" || confirm !== "yes") {
    redirect(detailHref(packageId, { revoke_error: "Confirmation required: tick the box before submitting." }));
  }

  const disposition = endingDisposition(formData);
  if (disposition === null) return { message: ENDING_CHOICE_NEEDED };

  try {
    const pkg = await getGrantPackage(packageId);
    if (!pkg || (pkg.persisted_status ?? pkg.status) !== "active") return { message: "That access was already removed." };
    // A package's members are fixed when it is approved, so these are the accesses the page showed.
    const active = pkg.children.filter((child) => child.grant_status === "active");
    const ids = (active.length ? active : pkg.children).map((child) => child.grant_id);
    await endAccess({ action: "revoke", grant_ids: ids, dispositions: Object.fromEntries(ids.map((id) => [id, disposition])) });
  } catch (err) {
    redirect(detailHref(packageId, { revoke_error: errorMessage(err) }));
  }

  redirect(detailHref(packageId, { revoked: "yes" }));
}
